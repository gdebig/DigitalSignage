import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { JsonRepository } from '../src/db/json-repository.js';
import { PgRepository } from '../src/db/pg-repository.js';
import { migrateJsonToPg } from '../src/db/migrate-json-to-pg.js';
import { createInMemoryPgPool } from './helpers/pg-sql-harness.js';

class FakeWs {
  readyState = 1;
  OPEN = 1;
  CONNECTING = 0;
  CLOSED = 3;
  sent: any[] = [];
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
  close() {
    this.readyState = 3;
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

function makeHello(deviceId: string, privateKeyPem: string) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = `n-s13-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sig = signP1363(privateKeyPem, `${deviceId}\n${ts}\n${nonce}`);
  return {
    v: 1,
    t: 'hello',
    id: `h-${Date.now()}`,
    ts: Date.now(),
    p: {
      device_id: deviceId,
      ts,
      nonce,
      sig,
      player_version: '1.0.0',
      platform: 'linux-x86_64',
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
  };
}

describe('S1-3 — Persistensi Penuh (PgRepository & berkas atomik terpisah JsonRepository)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function runRestartPersistenceScenario(mode: 'pg' | 'json') {
    const dir = mkdtempSync(join(tmpdir(), `signage-s13-${mode}-`));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sharedPool = mode === 'pg' ? createInMemoryPgPool() : null;

    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-3-persistence-cookie-secret-minimum-32-chars'
    });

    const createRepo = () =>
      mode === 'pg'
        ? new PgRepository({ pool: sharedPool!, storageDir: dir })
        : new JsonRepository(dir, { debounceMs: 20 });

    // === Boot #1 ===
    const repo1 = createRepo();
    const app1 = buildApp(config, { repository: repo1 });
    let app1Closed = false;
    cleanups.push(async () => {
      if (!app1Closed) {
        app1Closed = true;
        (app1 as any).realtimeService.close();
        await app1.close();
      }
    });
    await app1.ready();

    // 1. Login admin -> buat sesi CMS
    const loginRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    expect(loginRes.statusCode).toBe(200);
    const sessionCookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!;
    const csrf = loginRes.json().csrf_token as string;
    expect(sessionCookie).toBeDefined();

    // 2. Register + pair perangkat
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });

    const regRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: `Node-S13-${mode}`,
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
    const { device_id: deviceId, pairing_code: pairingCode } = regRes.json();

    const pairRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: { cookie: `__Host-session=${sessionCookie.value}`, 'x-csrf-token': csrf },
      payload: { code: pairingCode }
    });
    expect(pairRes.statusCode).toBe(200);

    // 3. Antrekan perintah saat node offline -> harus disimpan persisten
    const cmdRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/commands',
      headers: { cookie: `__Host-session=${sessionCookie.value}`, 'x-csrf-token': csrf },
      payload: { cmd: 'cmd.reload', params: { reason: 'persist-check' } }
    });
    expect(cmdRes.statusCode).toBe(200);
    expect(cmdRes.json().sent).toBe(false);

    // 4. Simpan juga event, proofOfPlay, nonce aktif & kedaluwarsa, sesi kedaluwarsa
    await repo1.saveEvent({
      id: 'ev-s13-1',
      device_id: deviceId,
      kind: 'render_error',
      detail: { code: 'e1' },
      ts: Date.now()
    });
    await repo1.saveProofOfPlay({
      id: 'pop-s13-1',
      screen_id: 'screen-lobby-01',
      item_id: 'item-1',
      started_at: Date.now(),
      duration_s: 15
    });
    await repo1.saveNonce(deviceId, 'nonce-valid', Date.now() + 60_000);
    await repo1.saveNonce(deviceId, 'nonce-expired', Date.now() - 5_000);
    await repo1.createSession({
      id: 'sess-expired-s13',
      user_id: 'usr-admin-01',
      csrf_token: 'c-exp',
      expires_at: Date.now() - 5_000
    });

    if (mode === 'json') {
      // Pastikan berkas terpisah sessions.json dan pending-commands.json dibuat atomik dengan izin 0600
      const sessionsPath = join(dir, 'sessions.json');
      const pendingPath = join(dir, 'pending-commands.json');
      expect(existsSync(sessionsPath)).toBe(true);
      expect(existsSync(pendingPath)).toBe(true);
      expect(statSync(sessionsPath).mode & 0o777).toBe(0o600);
      expect(statSync(pendingPath).mode & 0o777).toBe(0o600);

      // Pastikan db.json TIDAK menampung array sessions / pendingCommands (berkas terpisah)
      await repo1.flush();
      const dbJson = JSON.parse(readFileSync(join(dir, 'db.json'), 'utf8'));
      expect(dbJson.sessions).toBeUndefined();
      expect(dbJson.pendingCommands).toBeUndefined();
    }

    // Matikan server #1
    app1Closed = true;
    (app1 as any).realtimeService.close();
    await app1.close();

    // === Boot #2 (simulasi restart server) ===
    const repo2 = createRepo();
    const app2 = buildApp(config, { repository: repo2 });
    await app2.ready();
    cleanups.push(async () => {
      (app2 as any).realtimeService.close();
      await app2.close();
    });

    // A. Sesi CMS tetap aktif setelah restart!
    const meRes = await app2.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: `__Host-session=${sessionCookie.value}` }
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.username).toBe('admin');

    // B. TTL cleanup menghapus sesi & nonce kedaluwarsa, mempertahankan yang aktif
    await repo2.cleanExpiredNonces();
    await repo2.cleanExpiredSessions();
    expect(await repo2.getSession('sess-expired-s13')).toBeUndefined();
    if (mode === 'pg') {
      expect(await repo2.hasNonce(deviceId, 'nonce-valid')).toBe(true);
      expect(await repo2.hasNonce(deviceId, 'nonce-expired')).toBe(false);
      expect((await repo2.listEvents(deviceId)).some((e) => e.id === 'ev-s13-1')).toBe(true);
      expect((await repo2.listProofOfPlay('screen-lobby-01')).some((p) => p.id === 'pop-s13-1')).toBe(true);
    }

    // C. Perintah antre dari sebelum restart terkirim otomatis saat node kembali mengirim WS `hello`
    const ws = new FakeWs();
    (app2 as any).realtimeService.handleConnection(ws as any);
    ws.emitMessage(makeHello(deviceId, keys.privateKey));

    await new Promise((r) => setTimeout(r, 30));
    expect(ws.sent.some((m) => m.t === 'welcome')).toBe(true);
    expect(ws.sent.some((m) => m.t === 'cmd.reload')).toBe(true);

    // Setelah terkirim, pendingCommands untuk device ini kosong (tidak dikirim ganda)
    expect(await repo2.getPendingCommandsForDevice(deviceId)).toHaveLength(0);
  }

  it('mode PgRepository: restart server mempertahankan sesi CMS, events, proofOfPlay, nonces (TTL), dan mengirim perintah antre ke node yang kembali', async () => {
    await runRestartPersistenceScenario('pg');
  });

  it('mode JsonRepository: menyimpan sessions.json & pending-commands.json (berkas terpisah 0600 atomik) sehingga sesi & perintah antre bertahan melewati restart', async () => {
    await runRestartPersistenceScenario('json');
  });

  it('migrateJsonToPg ikut memigrasikan sessions aktif dan pendingCommands tertunda secara idempoten', async () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'signage-s13-mig-src-'));
    const dstDir = mkdtempSync(join(tmpdir(), 'signage-s13-mig-dst-'));
    cleanups.push(() => rmSync(srcDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(dstDir, { recursive: true, force: true }));

    const jsonRepo = new JsonRepository(srcDir, { debounceMs: 10 });
    jsonRepo.createSession({
      id: 'sess-mig-active',
      user_id: 'usr-admin-01',
      csrf_token: 'csrf-mig',
      expires_at: Date.now() + 60_000
    });
    jsonRepo.savePendingCommand({
      id: 'cmd-mig-1',
      screen_id: 'screen-lobby-01',
      device_id: 'dev-mig-1',
      payload: { v: 1, t: 'cmd.reload', id: 'cmd-mig-1', ts: Date.now(), p: {} },
      created_at: Date.now()
    });
    jsonRepo.flush();
    jsonRepo.close();

    const pgRepo = new PgRepository({ pool: createInMemoryPgPool(), storageDir: dstDir, autoSeedDefaults: false });
    await pgRepo.init();
    cleanups.push(() => pgRepo.close());

    const sum1 = await migrateJsonToPg(srcDir, pgRepo);
    expect(sum1.sessions).toBe(1);
    expect(sum1.pendingCommands).toBe(1);

    const sum2 = await migrateJsonToPg(srcDir, pgRepo);
    expect(sum2.sessions).toBe(1);
    expect(sum2.pendingCommands).toBe(1);

    expect((await pgRepo.getSession('sess-mig-active'))?.csrf_token).toBe('csrf-mig');
    expect(await pgRepo.getPendingCommandsForDevice('dev-mig-1')).toHaveLength(1);
  });
});
