import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  computeDeviceKeyFingerprint,
  formatRestStringToSignV2,
  signP1363,
  verifyCommandObject
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';

describe('SK1-5 — Token Rotasi 90 Hari, Pencabutan WS Seketika (SEC-T29), & Verifikasi Sidik Jari Pairing (SEC-T28 / SC-15 / SC-17)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupApp() {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-5-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sk1-5-cookie-secret-minimum-32-chars-long'
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      await app.close();
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token;
    const adminHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    return { app, config, dir, adminHeaders };
  }

  async function registerAndPair(app: any, adminHeaders: Record<string, string>) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubJwk = publicKey.export({ format: 'jwk' });
    const expectedFp = computeDeviceKeyFingerprint(pubJwk);

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-SK1-5',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-arm64',
        mode: 'host',
        version: '1.2.0',
        capabilities: {
          codecs: ['h264'],
          max_resolution: [1920, 1080],
          audio_out: 'hdmi',
          hls: true,
          webrtc: false,
          service_worker: false,
          wake_lock: true,
          mediacaps: {}
        }
      }
    });
    expect(regRes.statusCode).toBe(201);
    const regBody = regRes.json();
    expect(regBody.key_fingerprint).toBe(expectedFp);
    expect(expectedFp).toMatch(/^[A-Z2-7]{4}$/);

    // CMS pratinjau sidik jari perangkat sebelum menekan "Pasangkan"
    const fpLookup = await app.inject({
      method: 'GET',
      url: `/api/v1/pairing/${regBody.pairing_code}/fingerprint`,
      headers: adminHeaders
    });
    expect(fpLookup.statusCode).toBe(200);
    expect(fpLookup.json().key_fingerprint).toBe(expectedFp);

    // SEC-T28: Sidik jari salah -> ditolak 400 fingerprint_mismatch
    const wrongFp = expectedFp === 'AAAA' ? 'BBBB' : 'AAAA';
    const badPair = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: adminHeaders,
      payload: { code: regBody.pairing_code, fingerprint: wrongFp }
    });
    expect(badPair.statusCode).toBe(400);
    expect(badPair.json().code).toBe('fingerprint_mismatch');

    // Sidik jari cocok -> pairing berhasil
    const okPair = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: adminHeaders,
      payload: { code: regBody.pairing_code, fingerprint: expectedFp }
    });
    expect(okPair.statusCode).toBe(200);

    const pollRes = await app.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${regBody.device_id}`,
      headers: { Authorization: `Poll ${regBody.poll_token}` }
    });
    const deviceToken = pollRes.json().device_token as string;
    return { deviceId: regBody.device_id as string, deviceToken, privateKey, pubJwk, expectedFp };
  }

  it('SEC-T28 & SEC-T29: verifies pairing key fingerprint and immediately closes active WS with bye{revoked} within <= 2s on device revocation', async () => {
    const { app, adminHeaders } = await setupApp();
    const { deviceId, deviceToken, privateKey } = await registerAndPair(app, adminHeaders);

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/player`);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {}
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const received: any[] = [];
    ws.on('message', (d) => received.push(JSON.parse(d.toString())));

    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomUUID();
    ws.send(
      JSON.stringify({
        v: 1,
        t: 'hello',
        id: 'h-revoke',
        ts: Date.now(),
        p: {
          device_id: deviceId,
          ts,
          nonce,
          sig: signP1363(privateKey, `${deviceId}\n${ts}\n${nonce}`)
        }
      })
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(received.some((m) => m.t === 'welcome')).toBe(true);

    // SEC-T29: Cabut perangkat via unpair -> WS harus tertutup dalam <= 2 dtk dengan pesan bye{revoked}
    const closePromise = new Promise<{ code: number; elapsedMs: number }>((resolve) => {
      const start = Date.now();
      ws.once('close', (code) => resolve({ code, elapsedMs: Date.now() - start }));
    });

    const unpairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/unpair',
      headers: adminHeaders
    });
    expect(unpairRes.statusCode).toBe(200);

    const closed = await closePromise;
    expect(closed.elapsedMs).toBeLessThan(2000);
    expect(received.some((m) => m.t === 'bye' && m.p?.reason === 'revoked')).toBe(true);

    // Token yang dicabut ditolak pada REST (401 device_revoked)
    const ts2 = Math.floor(Date.now() / 1000);
    const n2 = randomUUID();
    const checkAfterRevoke = await app.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: {
        authorization: `Device ${deviceToken}`,
        'x-device-id': deviceId,
        'x-ts': String(ts2),
        'x-nonce': n2,
        'x-sig-ver': '2',
        'x-sig': signP1363(privateKey, formatRestStringToSignV2('GET', '/api/v1/player/check', deviceId, ts2, n2, ''))
      }
    });
    expect(checkAfterRevoke.statusCode).toBe(401);
    expect(checkAfterRevoke.json().code).toBe('device_revoked');
  });

  it('SC-15: rotates device token via signed cmd.token.rotate with 10-minute grace window and confirms rotation on first use of new token', async () => {
    const { app, dir, adminHeaders } = await setupApp();
    const keyService = (app as any).keyService;
    const db = (app as any).db;
    const { deviceId, deviceToken: oldToken, privateKey } = await registerAndPair(app, adminHeaders);

    // Connect device WS to receive signed cmd.token.rotate
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/player`);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {}
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const received: any[] = [];
    ws.on('message', (d) => received.push(JSON.parse(d.toString())));

    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomUUID();
    ws.send(
      JSON.stringify({
        v: 1,
        t: 'hello',
        id: 'h-rot',
        ts: Date.now(),
        p: {
          device_id: deviceId,
          ts,
          nonce,
          sig: signP1363(privateKey, `${deviceId}\n${ts}\n${nonce}`)
        }
      })
    );
    await new Promise((r) => setTimeout(r, 120));

    // Trigger Admin token rotation
    const rotRes = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/rotate-token',
      headers: adminHeaders
    });
    expect(rotRes.statusCode).toBe(200);
    expect(rotRes.json().ok).toBe(true);

    await new Promise((r) => setTimeout(r, 120));
    const rotCmd = received.find((m) => m.t === 'cmd.token.rotate');
    expect(rotCmd).toBeDefined();
    const { key: _k, ...signedPayload } = rotCmd.p;
    expect(verifyCommandObject(keyService.getPublicKeyPem(), signedPayload)).toBe(true);
    const newToken = rotCmd.p.new_token as string;
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);

    // Nol plaintext token di db.json
    await db.flush();
    const rawDb = readFileSync(join(dir, 'db.json'), 'utf8');
    expect(rawDb).not.toContain(oldToken);
    expect(rawDb).not.toContain(newToken);

    const callCheck = async (tok: string) => {
      const t = Math.floor(Date.now() / 1000);
      const n = randomUUID();
      return app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: {
          authorization: `Device ${tok}`,
          'x-device-id': deviceId,
          'x-ts': String(t),
          'x-nonce': n,
          'x-sig-ver': '2',
          'x-sig': signP1363(privateKey, formatRestStringToSignV2('GET', '/api/v1/player/check', deviceId, t, n, ''))
        }
      });
    };

    // 1. Token lama masih diterima selama masa tenggang 10 menit sebelum konfirmasi
    expect((await callCheck(oldToken)).statusCode).toBe(200);

    // 2. Perangkat memakai token baru -> mengonfirmasi rotasi
    expect((await callCheck(newToken)).statusCode).toBe(200);

    // 3. Setelah dikonfirmasi dengan token baru, token lama langsung ditolak 401 invalid_token
    const oldAfterConfirm = await callCheck(oldToken);
    expect(oldAfterConfirm.statusCode).toBe(401);
    expect(oldAfterConfirm.json().code).toBe('invalid_token');
  });
});
