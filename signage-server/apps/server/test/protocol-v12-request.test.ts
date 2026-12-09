import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  formatRestStringToSign,
  formatRestStringToSignV2,
  signP1363
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { hashDeviceToken } from '../src/security/secrets.js';

describe('SK1-3 — Protokol v1.2 Jalur Permintaan (SC-04/05/06/09/10, SEC-T20/T21/T22/T27)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupApp(dir?: string, extraEnv: Record<string, string> = {}) {
    const storageDir = dir ?? mkdtempSync(join(tmpdir(), 'signage-sk1-3-'));
    if (!dir) {
      cleanups.push(() => rmSync(storageDir, { recursive: true, force: true }));
    }
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: storageDir,
      COOKIE_SECRET: 'sk1-3-cookie-secret-minimum-32-chars-long',
      ...extraEnv
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      await app.close();
    });
    return { app, config, storageDir };
  }

  async function seedDevice(app: any, deviceId: string, token: string) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubJwk = publicKey.export({ format: 'jwk' });
    await app.db.saveDevice({
      id: deviceId,
      public_key: pubJwk,
      token_hash: hashDeviceToken(token),
      platform: 'linux',
      mode: 'browser',
      version: '1.2.0',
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
      created_at: Date.now()
    });
    await app.db.saveScreen({
      id: `screen-${deviceId}`,
      name: `Screen ${deviceId}`,
      group_id: 'group-lobby',
      group_key: 'lobby',
      device_id: deviceId,
      playlist_id: null,
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      status: 'offline',
      created_at: Date.now()
    });
    await app.db.flush();
    return { publicKey, privateKey };
  }

  it('SEC-T21 / SC-04: verifies X-Sig-Ver: 2 over exact raw body bytes + sorted query + device_id, and supports v1 deprecation date', async () => {
    const { app } = await setupApp();
    const tokenA = 'tok-device-a-secret-32-chars-minimum';
    const keysA = await seedDevice(app, 'dev-v2-a', tokenA);

    // /healthz announces X-Sig-Ver: 2 header while keeping minimal body (SK0-6)
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    expect(health.statusCode).toBe(200);
    expect(health.headers['x-sig-ver']).toBe('2');
    expect(Object.keys(health.json()).sort()).toEqual(['database', 'status', 'timestamp']);

    // 1. Raw body with non-canonical whitespace & key order + unsorted query string
    const rawBody = '{  "state" : "playing",   "manifest_version": "v1" }';
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomUUID();
    const url = '/api/v1/player/status?z=2&a=1';
    const sig = signP1363(
      keysA.privateKey,
      formatRestStringToSignV2('POST', url, 'dev-v2-a', ts, nonce, rawBody)
    );

    const okRes = await app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-v2-a',
        'x-ts': String(ts),
        'x-nonce': nonce,
        'x-sig-ver': '2',
        'x-sig': sig
      },
      payload: rawBody
    });
    expect(okRes.statusCode).toBe(200);

    // 2. SEC-T21: Mutate a single whitespace byte in body -> 401 bad_signature
    const nonce2 = randomUUID();
    const sig2 = signP1363(
      keysA.privateKey,
      formatRestStringToSignV2('POST', url, 'dev-v2-a', ts, nonce2, rawBody)
    );
    const tamperedBody = '{ "state" : "playing",   "manifest_version": "v1" }';
    const tamperedBodyRes = await app.inject({
      method: 'POST',
      url,
      headers: {
        'content-type': 'application/json',
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-v2-a',
        'x-ts': String(ts),
        'x-nonce': nonce2,
        'x-sig-ver': '2',
        'x-sig': sig2
      },
      payload: tamperedBody
    });
    expect(tamperedBodyRes.statusCode).toBe(401);
    expect(tamperedBodyRes.json().code).toBe('bad_signature');

    // 3. SEC-T21: Mutate query parameter -> 401 bad_signature
    const nonce3 = randomUUID();
    const sig3 = signP1363(
      keysA.privateKey,
      formatRestStringToSignV2('POST', '/api/v1/player/status?a=1&z=2', 'dev-v2-a', ts, nonce3, rawBody)
    );
    const tamperedQueryRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/status?a=1&z=9',
      headers: {
        'content-type': 'application/json',
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-v2-a',
        'x-ts': String(ts),
        'x-nonce': nonce3,
        'x-sig-ver': '2',
        'x-sig': sig3
      },
      payload: rawBody
    });
    expect(tamperedQueryRes.statusCode).toBe(401);
    expect(tamperedQueryRes.json().code).toBe('bad_signature');

    // 4. v1 deprecation date enforcement
    const { app: v2OnlyApp } = await setupApp(undefined, {
      SIG_V1_DEPRECATION_DATE: '2020-01-01T00:00:00Z'
    });
    const keysDep = await seedDevice(v2OnlyApp, 'dev-dep', tokenA);
    const nonceDep = randomUUID();
    const v1Sig = signP1363(
      keysDep.privateKey,
      formatRestStringToSign('GET', '/api/v1/player/check', ts, nonceDep, '')
    );
    const v1Rejected = await v2OnlyApp.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: {
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-dep',
        'x-ts': String(ts),
        'x-nonce': nonceDep,
        'x-sig': v1Sig
      }
    });
    expect(v1Rejected.statusCode).toBe(401);
    expect(v1Rejected.json().code).toBe('bad_request_auth');
  });

  it('SEC-T20 & SEC-T22: persists 10-minute nonces across server restarts and rejects cross-device token/key mix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-3-restart-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const { app: app1 } = await setupApp(dir);
    const tokenA = 'tok-restart-a-32-chars-minimum-111';
    const tokenB = 'tok-restart-b-32-chars-minimum-222';
    const keysA = await seedDevice(app1, 'dev-a', tokenA);
    const keysB = await seedDevice(app1, 'dev-b', tokenB);

    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomUUID();
    const sigA = signP1363(
      keysA.privateKey,
      formatRestStringToSignV2('GET', '/api/v1/player/check', 'dev-a', ts, nonce, '')
    );

    const firstRes = await app1.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: {
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-a',
        'x-ts': String(ts),
        'x-nonce': nonce,
        'x-sig-ver': '2',
        'x-sig': sigA
      }
    });
    expect(firstRes.statusCode).toBe(200);

    // SEC-T22: Token perangkat A dipakai dengan kunci/ID perangkat B -> ditolak
    const mixNonce = randomUUID();
    const sigB = signP1363(
      keysB.privateKey,
      formatRestStringToSignV2('GET', '/api/v1/player/check', 'dev-a', ts, mixNonce, '')
    );
    const mixRes = await app1.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: {
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-a',
        'x-ts': String(ts),
        'x-nonce': mixNonce,
        'x-sig-ver': '2',
        'x-sig': sigB
      }
    });
    expect(mixRes.statusCode).toBe(401);
    expect(mixRes.json().code).toBe('bad_signature');

    // Restart server pada STORAGE_DIR yang sama -> replay nonce lama HARUS tetap ditolak 409 nonce_reused
    await app1.close();
    const { app: app2 } = await setupApp(dir);
    const replayAfterRestart = await app2.inject({
      method: 'GET',
      url: '/api/v1/player/check',
      headers: {
        authorization: `Device ${tokenA}`,
        'x-device-id': 'dev-a',
        'x-ts': String(ts),
        'x-nonce': nonce,
        'x-sig-ver': '2',
        'x-sig': sigA
      }
    });
    expect(replayAfterRestart.statusCode).toBe(409);
    expect(replayAfterRestart.json().code).toBe('nonce_reused');
  });

  it('SEC-T27 & SC-10: rejects WS with Origin header, enforces monotonic seq, emits welcome.session_id/sig_ver, and enforces strict Zod + JSON depth <= 8', async () => {
    const { app } = await setupApp();
    const token = 'tok-ws-v12-secret-32-chars-minimum';
    const keys = await seedDevice(app, 'dev-ws-v12', token);

    // 1. SC-10 strict schema: unknown field on /api/v1/player/status -> 400
    const ts = Math.floor(Date.now() / 1000);
    const badFieldBody = JSON.stringify({ state: 'playing', unknown_injected: true });
    const n1 = randomUUID();
    const s1 = signP1363(
      keys.privateKey,
      formatRestStringToSignV2('POST', '/api/v1/player/status', 'dev-ws-v12', ts, n1, badFieldBody)
    );
    const strictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/status',
      headers: {
        'content-type': 'application/json',
        authorization: `Device ${token}`,
        'x-device-id': 'dev-ws-v12',
        'x-ts': String(ts),
        'x-nonce': n1,
        'x-sig-ver': '2',
        'x-sig': s1
      },
      payload: badFieldBody
    });
    expect(strictRes.statusCode).toBe(400);

    // 2. SC-10 JSON depth > 8 -> 400
    const deepObj: any = { a: { b: { c: { d: { e: { f: { g: { h: { i: 'too-deep' } } } } } } } } };
    const deepBody = JSON.stringify({ kind: 'error', detail: deepObj });
    const n2 = randomUUID();
    const s2 = signP1363(
      keys.privateKey,
      formatRestStringToSignV2('POST', '/api/v1/player/events', 'dev-ws-v12', ts, n2, deepBody)
    );
    const deepRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/events',
      headers: {
        'content-type': 'application/json',
        authorization: `Device ${token}`,
        'x-device-id': 'dev-ws-v12',
        'x-ts': String(ts),
        'x-nonce': n2,
        'x-sig-ver': '2',
        'x-sig': s2
      },
      payload: deepBody
    });
    expect(deepRes.statusCode).toBe(400);

    // 3. SEC-T27: WebSocket with Origin header -> rejected
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = `${address.replace(/^http/, 'ws')}/ws/player`;

    const originRejected = await new Promise<boolean>((resolve) => {
      const wsOrigin = new WebSocket(wsUrl, { headers: { Origin: 'https://evil-browser.example' } });
      wsOrigin.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode === 403);
      });
      wsOrigin.once('close', (code) => resolve(code === 1008));
      wsOrigin.once('error', () => resolve(true));
      wsOrigin.once('open', () => {
        wsOrigin.close();
        resolve(false);
      });
    });
    expect(originRejected).toBe(true);

    // 4. Valid WS without Origin -> welcome contains session_id & sig_ver: 2, monotonic seq enforced
    const ws = new WebSocket(wsUrl);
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
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));

    const helloTs = Math.floor(Date.now() / 1000);
    const helloNonce = randomUUID();
    const helloSig = signP1363(keys.privateKey, `dev-ws-v12\n${helloTs}\n${helloNonce}`);
    ws.send(
      JSON.stringify({
        v: 1,
        t: 'hello',
        id: 'h-1',
        ts: Date.now(),
        p: { device_id: 'dev-ws-v12', ts: helloTs, nonce: helloNonce, sig: helloSig }
      })
    );

    await new Promise((r) => setTimeout(r, 150));
    const welcome = received.find((m) => m.t === 'welcome');
    expect(welcome).toBeDefined();
    expect(typeof welcome.p.session_id).toBe('string');
    expect(welcome.p.session_id.length).toBeGreaterThanOrEqual(16);
    expect(welcome.p.sig_ver).toBe(2);

    // seq = 1 -> accepted (ack)
    ws.send(
      JSON.stringify({
        v: 1,
        t: 'heartbeat',
        id: 'hb-1',
        seq: 1,
        ts: Date.now(),
        p: { state: 'playing', manifest_version: 'v1' }
      })
    );
    // seq = 1 (duplicate / rollback) -> dropped with error, NOT acked!
    ws.send(
      JSON.stringify({
        v: 1,
        t: 'heartbeat',
        id: 'hb-dup',
        seq: 1,
        ts: Date.now(),
        p: { state: 'playing', manifest_version: 'v1' }
      })
    );
    await new Promise((r) => setTimeout(r, 150));

    expect(received.some((m) => m.t === 'ack' && m.id === 'hb-1')).toBe(true);
    expect(received.some((m) => m.t === 'ack' && m.id === 'hb-dup')).toBe(false);
    expect(received.some((m) => m.t === 'error' && m.p?.code === 'seq_rollback')).toBe(true);
  });
});
