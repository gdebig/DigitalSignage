import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import {
  PAIRING_CODE_LENGTH,
  formatRestStringToSign,
  signP1363
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { generatePairingCode } from '../src/pairing/service.js';
import { PairingRateLimiter } from '../src/security/rate-limit.js';
import { JsonRepository } from '../src/db/json-repository.js';
import { PgRepository } from '../src/db/pg-repository.js';
import { migrateJsonToPg } from '../src/db/migrate-json-to-pg.js';
import { createInMemoryPgPool } from './helpers/pg-sql-harness.js';

const PAIRING_SERVICE_SRC = resolve(import.meta.dirname, '../src/pairing/service.ts');

describe('S1-5 — Pengerasan Pairing (8 char non-ambigu, randomInt, 10/mnt/IP) & Migrasi Token Hash', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('menghasilkan kode pairing 8 karakter tanpa karakter ambigu (0/O/1/I/L) memakai crypto.randomInt', () => {
    expect(PAIRING_CODE_LENGTH).toBe(8);

    const src = readFileSync(PAIRING_SERVICE_SRC, 'utf8');
    expect(src).toContain('randomInt');

    const ambiguous = /[0O1IL]/;
    const allowed = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;
    const generated = new Set<string>();

    for (let i = 0; i < 200; i++) {
      const code = generatePairingCode();
      expect(code).toHaveLength(8);
      expect(ambiguous.test(code)).toBe(false);
      expect(allowed.test(code)).toBe(true);
      generated.add(code);
    }

    // 200 kode dari 32^8 ruang harus unik
    expect(generated.size).toBe(200);
  });

  it('PairingRateLimiter membatasi 10 permintaan/menit/IP dan pulih setelah jendela 60 detik', () => {
    let now = 1_700_000_000_000;
    const limiter = new PairingRateLimiter({ maxRequests: 10, windowMs: 60_000, nowProvider: () => now });

    for (let i = 0; i < 10; i++) {
      expect(limiter.consume('10.0.0.5').allowed).toBe(true);
    }

    // Permintaan ke-11 dari IP sama ditolak
    const blocked = limiter.consume('10.0.0.5');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);

    // IP lain tetap diizinkan
    expect(limiter.consume('10.0.0.6').allowed).toBe(true);

    // Setelah jendela 60 detik lewat, IP pertama pulih
    now += 61_000;
    expect(limiter.consume('10.0.0.5').allowed).toBe(true);
  });

  it('membatasi brute-force pada POST /api/v1/screens/:id/pair dan POST /api/v1/player/register (maks 10/menit/IP -> 429)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s15-rl-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-5-rate-limit-cookie-secret-minimum-32-chars'
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService.close();
      await app.close();
    });

    // Login admin
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    expect(loginRes.statusCode).toBe(200);
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;

    // 10 percobaan brute-force kode salah -> 400; ke-11 -> 429 + Retry-After
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/screens/screen-lobby-01/pair',
        remoteAddress: '198.51.100.10',
        headers: { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf },
        payload: { code: `ABCDEF2${i}` }
      });
      expect(res.statusCode).toBe(400);
    }

    const pairBlocked = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      remoteAddress: '198.51.100.10',
      headers: { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf },
      payload: { code: 'ABCDEF33' }
    });
    expect(pairBlocked.statusCode).toBe(429);
    expect(Number(pairBlocked.headers['retry-after'])).toBeGreaterThan(0);

    // Uji rate limit 10/menit/IP juga pada POST /api/v1/player/register
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });
    const regBody = {
      node_name: 'RL-Node',
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      public_key: pubJwk,
      platform: 'linux',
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
    };

    for (let i = 0; i < 10; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/player/register',
        remoteAddress: '198.51.100.20',
        payload: regBody
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().pairing_code).toHaveLength(8);
    }

    const regBlocked = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      remoteAddress: '198.51.100.20',
      payload: regBody
    });
    expect(regBlocked.statusCode).toBe(429);
    expect(Number(regBlocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('migrasi perangkat legacy ber-raw_token menyimpan token_hash SHA-256 saja & perangkat lama tetap terautentikasi (Json & Pg)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s15-legacy-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const deviceKeys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });
    const legacyRawToken = 'dev_tok_legacy_plaintext_secret_987654321';

    // Tulis db.json legacy yang hanya memiliki raw_token (tanpa token_hash)
    writeFileSync(
      join(dir, 'db.json'),
      JSON.stringify(
        {
          users: [],
          groups: [{ id: 'group-lobby', name: 'Lobby', playlist_id: null, created_at: 1000 }],
          screens: [
            {
              id: 'screen-legacy',
              name: 'Legacy Screen',
              group_id: 'group-lobby',
              orientation: 'landscape',
              timezone: 'Asia/Jakarta',
              critical: false,
              device_id: 'dev-legacy-01',
              status: 'playing',
              created_at: 1000
            }
          ],
          playlists: [],
          devices: [
            {
              id: 'dev-legacy-01',
              public_key: deviceJwk,
              raw_token: legacyRawToken,
              platform: 'linux',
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
              },
              created_at: 1000
            }
          ],
          pairings: [],
          media: [],
          auditLogs: []
        },
        null,
        2
      )
    );

    const buildSignedCheckHeaders = (token: string, nonce: string) => {
      const tsSec = Math.floor(Date.now() / 1000);
      const sig = signP1363(
        deviceKeys.privateKey,
        formatRestStringToSign('GET', '/api/v1/player/check', tsSec, nonce, '')
      );
      return {
        authorization: `Device ${token}`,
        'x-device-id': 'dev-legacy-01',
        'x-ts': String(tsSec),
        'x-nonce': nonce,
        'x-sig': sig
      };
    };

    // 1. Uji pada JsonRepository (migrasi otomatis saat load)
    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-5-legacy-migration-cookie-secret-32-chars'
    });
    const appJson = buildApp(config);
    await appJson.ready();
    cleanups.push(async () => {
      (appJson as any).realtimeService.close();
      await appJson.close();
    });

    // Pastikan raw_token sudah hilang dari db.json di disk
    const persistedRaw = readFileSync(join(dir, 'db.json'), 'utf8');
    expect(persistedRaw).not.toContain(legacyRawToken);
    expect(persistedRaw).not.toContain('"raw_token"');

    // Perangkat lama tetap terautentikasi dengan token aslinya!
    const okJson = await appJson.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: buildSignedCheckHeaders(legacyRawToken, 'n-legacy-json-ok')
    });
    expect(okJson.statusCode).toBe(200);

    // Token salah ditolak 401 invalid_token
    const badJson = await appJson.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: buildSignedCheckHeaders('dev_tok_wrong_token', 'n-legacy-json-bad')
    });
    expect(badJson.statusCode).toBe(401);
    expect(badJson.json().code).toBe('invalid_token');

    // 2. Migrasi ke PgRepository: perangkat lama tetap terautentikasi!
    const pgRepo = new PgRepository({ pool: createInMemoryPgPool(), storageDir: dir, autoSeedDefaults: false });
    await migrateJsonToPg(appJson['db' as keyof typeof appJson] as JsonRepository, pgRepo);

    const appPg = buildApp(config, { repository: pgRepo });
    await appPg.ready();
    cleanups.push(async () => {
      (appPg as any).realtimeService.close();
      await appPg.close();
    });

    const okPg = await appPg.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: buildSignedCheckHeaders(legacyRawToken, 'n-legacy-pg-ok')
    });
    expect(okPg.statusCode).toBe(200);
  });
});
