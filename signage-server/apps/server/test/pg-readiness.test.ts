import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { formatRestStringToSign, signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { PgRepository } from '../src/db/pg-repository.js';
import { computePgRetryDelayMs } from '../src/db/readiness.js';
import type { PgClientLike, PgPoolLike } from '../src/db/migrations.js';
import { createInMemoryPgPool } from './helpers/pg-sql-harness.js';

function createToggleablePgPool(initiallyOnline: boolean): {
  pool: PgPoolLike;
  setOnline: (online: boolean) => void;
  getFailedAttempts: () => number;
} {
  const inner = createInMemoryPgPool();
  let online = initiallyOnline;
  let failedAttempts = 0;

  const refuse = () => {
    failedAttempts += 1;
    const err = new Error('connect ECONNREFUSED 127.0.0.1:5432') as NodeJS.ErrnoException;
    err.code = 'ECONNREFUSED';
    return err;
  };

  const pool: PgPoolLike = {
    async query(text: string, params?: any[]) {
      if (!online) throw refuse();
      return inner.query(text, params);
    },
    async connect(): Promise<PgClientLike> {
      if (!online) throw refuse();
      const client = await inner.connect();
      return {
        ...client,
        async query(text: string, params?: any[]) {
          if (!online) throw refuse();
          return client.query(text, params);
        }
      };
    },
    async end() {
      await inner.end();
    }
  };

  return {
    pool,
    setOnline: (v: boolean) => {
      online = v;
    },
    getFailedAttempts: () => failedAttempts
  };
}

class FakeWs {
  readyState = 1;
  OPEN = 1;
  CONNECTING = 0;
  CLOSED = 3;
  sent: any[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  handlers = new Map<string, Array<(...args: any[]) => void>>();

  on(event: string, fn: (...args: any[]) => void) {
    const arr = this.handlers.get(event) ?? [];
    arr.push(fn);
    this.handlers.set(event, arr);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  ping() {}
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }
  terminate() {
    this.readyState = 3;
  }
  emitMessage(payload: any) {
    for (const fn of this.handlers.get('message') ?? []) {
      fn(Buffer.from(JSON.stringify(payload)));
    }
  }
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timeout (${timeoutMs} ms) menunggu: ${label}`);
}

describe('S1-4 — Kesiapan PostgreSQL, Backoff, /healthz 503 & Transient Node Redirect', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('computePgRetryDelayMs menerapkan backoff eksponensial hingga batas maksimum', () => {
    expect(computePgRetryDelayMs(0, 500, 15_000)).toBe(500);
    expect(computePgRetryDelayMs(1, 500, 15_000)).toBe(1000);
    expect(computePgRetryDelayMs(2, 500, 15_000)).toBe(2000);
    expect(computePgRetryDelayMs(3, 500, 15_000)).toBe(4000);
    expect(computePgRetryDelayMs(4, 500, 15_000)).toBe(8000);
    expect(computePgRetryDelayMs(5, 500, 15_000)).toBe(15_000);
    expect(computePgRetryDelayMs(10, 500, 15_000)).toBe(15_000);
  });

  it('start server sebelum PG hidup tidak crash; /healthz 503 & node mendapat 503 transient + WS 1013; pulih otomatis ke 200 saat PG hidup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s14-readiness-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // PG awalnya MATI (ECONNREFUSED)
    const toggle = createToggleablePgPool(false);
    const pgRepo = new PgRepository({ pool: toggle.pool, storageDir: dir });

    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-4-pg-readiness-cookie-secret-minimum-32-chars'
    });

    const app = buildApp(config, {
      repository: pgRepo,
      pgReadiness: { initialRetryMs: 25, maxRetryMs: 100 }
    });
    cleanups.push(async () => {
      (app as any).realtimeService.close();
      await app.close();
    });

    // 1. app.ready() WAJIB berhasil (server tidak keluar/crash walau PG mati!)
    await expect(app.ready()).resolves.toBeDefined();

    // 2. /healthz mengembalikan 503 database:'down' + X-Server-Time
    const healthDown = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthDown.statusCode).toBe(503);
    expect(healthDown.headers['x-server-time']).toBeDefined();
    expect(healthDown.json()).toMatchObject({ status: 'fail', database: 'down' });

    // 3. Permintaan REST node saat PG down mengembalikan 503 transient + Retry-After (BUKAN 401 device_not_found!)
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const tsSec = Math.floor(Date.now() / 1000);
    const nonce = `n-s14-${Date.now()}`;
    const sig = signP1363(
      keys.privateKey,
      formatRestStringToSign('GET', '/api/v1/player/manifest', tsSec, nonce, '')
    );

    const manifestWhileDown = await app.inject({
      method: 'GET',
      url: '/api/v1/player/manifest',
      headers: {
        authorization: 'Device any-token',
        'x-device-id': 'dev-existing-01',
        'x-ts': String(tsSec),
        'x-nonce': nonce,
        'x-sig': sig
      }
    });
    expect(manifestWhileDown.statusCode).toBe(503);
    expect(manifestWhileDown.headers['retry-after']).toBeDefined();
    expect(manifestWhileDown.json().code).toBe('service_unavailable');

    // 4. WebSocket hello saat PG down ditutup dengan kode 1013 (Try Again Later / transient), bukan 1008
    const ws = new FakeWs();
    (app as any).realtimeService.handleConnection(ws as any);
    ws.emitMessage({
      v: 1,
      t: 'hello',
      id: 'h-down',
      ts: Date.now(),
      p: {
        device_id: 'dev-existing-01',
        ts: tsSec,
        nonce: `ws-${Date.now()}`,
        sig: signP1363(keys.privateKey, `dev-existing-01\n${tsSec}\nws-${Date.now()}`),
        player_version: '1.0.0',
        platform: 'linux',
        mode: 'web',
        capabilities: {
          codecs: ['h264'],
          max_resolution: [1920, 1080],
          audio_out: 'hdmi',
          hls: true,
          webrtc: false,
          service_worker: false,
          wake_lock: false,
          mediacaps: {}
        }
      }
    });
    await waitFor(() => ws.closedWith !== null, 2000, 'WS closed with 1013 while PG down');
    expect(ws.closedWith?.code).toBe(1013);

    // Pastikan retry latar belakang benar-benar berjalan
    await waitFor(() => toggle.getFailedAttempts() >= 2, 2000, 'at least 2 PG retry attempts');

    // 5. Hidupkan PostgreSQL → server otomatis pulih tanpa restart!
    toggle.setOnline(true);

    await waitFor(
      async () => {
        const res = await app.inject({ method: 'GET', url: '/healthz' });
        return res.statusCode === 200 && res.json().database === 'connected';
      },
      3000,
      '/healthz becomes 200 connected after PG starts'
    );

    // 6. Login admin (seeded setelah PG siap) & register node langsung berhasil!
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    expect(loginRes.statusCode).toBe(200);

    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-After-PG-Up',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-x86_64',
        mode: 'web',
        version: '1.0.0',
        capabilities: {
          codecs: ['h264'],
          max_resolution: [1920, 1080],
          audio_out: 'hdmi',
          hls: true,
          webrtc: false,
          service_worker: false,
          wake_lock: false,
          mediacaps: {}
        }
      }
    });
    expect(regRes.statusCode).toBe(201);

    // 7. Jika PG turun lagi di tengah operasi → /healthz 503 & pulih lagi ke 200 saat PG kembali hidup
    toggle.setOnline(false);
    const healthDrop = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthDrop.statusCode).toBe(503);
    expect(healthDrop.json().database).toBe('down');

    toggle.setOnline(true);
    const healthRecovered = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRecovered.statusCode).toBe(200);
    expect(healthRecovered.json().database).toBe('connected');
  });
});
