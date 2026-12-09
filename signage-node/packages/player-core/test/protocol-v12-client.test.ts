import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import WebSocket from 'ws';
import { computeDeviceKeyFingerprint, signP1363 } from '@signage/protocol';
import { ClockManager, SignerManager, ConnectionManager, CommandHandler, TelemetryManager } from '../src/index.js';
import { buildApp } from '../../../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../../../signage-server/apps/server/src/config/index.js';

describe('SN1-9 — Protokol v1.2 Klien (X-Sig-Ver: 2, WS seq/session_id, cmd.token.rotate & Sidik Jari Pairing)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeMemoryStorage() {
    const kv = new Map<string, string>();
    return {
      kv,
      getItem: async (k: string) => kv.get(k) ?? null,
      setItem: async (k: string, v: string) => void kv.set(k, v),
      removeItem: async (k: string) => void kv.delete(k),
      saveAsset: async () => {},
      hasAsset: async () => false,
      getAssetUri: async () => null,
      deleteAsset: async () => {},
      listAssets: async () => []
    };
  }

  it('signs REST requests with X-Sig-Ver: 2 (raw body + query + device_id), matches server key_fingerprint, emits monotonic WS seq, and executes cmd.token.rotate end-to-end against real signage-server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sn1-9-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Server memaksa v2 saja (v1 sudah kedaluwarsa!)
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sn1-9-cookie-secret-minimum-32-chars-long',
      SIG_V1_DEPRECATION_DATE: '2020-01-01T00:00:00Z'
    });
    const serverApp = buildApp(config);
    await serverApp.ready();
    const serverUrl = await serverApp.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      (serverApp as any).realtimeService?.close();
      await serverApp.close();
    });

    // Pasangan kunci perangkat
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubJwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
    const keyStore = {
      getPublicKeyJwk: async () => pubJwk,
      signP1363: async (data: string | Uint8Array) => signP1363(privateKey, data)
    };
    const storage = makeMemoryStorage();
    const clock = new ClockManager();

    // 1. Registrasi & verifikasi sidik jari kunci 4-char Base32 identik antara klien & server (SC-17)
    const regRes = await fetch(`${serverUrl}/api/v1/player/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        node_name: 'Node-SN1-9',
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
      })
    });
    expect(regRes.status).toBe(201);
    const regBody: any = await regRes.json();

    // Login Admin & Pair dengan verifikasi fingerprint
    const loginRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token;
    const adminHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    const expectedFp = computeDeviceKeyFingerprint(pubJwk as any);
    expect(regBody.key_fingerprint).toBe(expectedFp);

    const pairRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: adminHeaders,
      payload: { code: regBody.pairing_code, fingerprint: expectedFp }
    });
    expect(pairRes.statusCode).toBe(200);

    const pollRes = await fetch(`${serverUrl}/api/v1/player/pairing/${regBody.device_id}`, {
      headers: { Authorization: `Poll ${regBody.poll_token}` }
    });
    const pollBody: any = await pollRes.json();
    const initialToken = pollBody.device_token as string;

    const signer = new SignerManager(keyStore, clock, regBody.device_id, initialToken, storage);
    signer.setServerSigningKeys(pollBody.server_signing_keys);
    expect(await signer.getKeyFingerprint()).toBe(expectedFp);

    // 2. X-Sig-Ver: 2 atas byte mentah + query terurut diterima server v2-only
    const rawBody = '{   "state": "playing",  "manifest_version": "v2" }';
    const statusPath = '/api/v1/player/status?z=9&a=1';
    const v2Headers = await signer.buildSignedRestHeaders('POST', statusPath, rawBody);
    expect(v2Headers['X-Sig-Ver']).toBe('2');

    const statusRes = await fetch(`${serverUrl}${statusPath}`, {
      method: 'POST',
      headers: { ...v2Headers, 'Content-Type': 'application/json' },
      body: rawBody
    });
    expect(statusRes.status).toBe(200);

    // 3. ConnectionManager menerima welcome.session_id, mengirim seq monoton (1, 2), dan menerima cmd.token.rotate
    const sentFrames: any[] = [];
    const netAdapter = {
      fetch: (u: string, i?: any) => fetch(u, i),
      createWebSocket: (u: string, protocols?: string | string[]) => {
        const ws = new WebSocket(u, protocols);
        const origSend = ws.send.bind(ws);
        (ws as any).send = (data: any) => {
          try {
            sentFrames.push(JSON.parse(String(data)));
          } catch {}
          return origSend(data);
        };
        return ws as any;
      }
    };
    const deviceInfo = {
      getAppVersion: () => '1.2.0',
      getPlatform: () => 'linux',
      getMode: () => 'host' as const,
      getCapabilities: () => ({
        codecs: ['h264'],
        max_resolution: [1920, 1080] as [number, number],
        audio_out: 'hdmi',
        hls: true,
        webrtc: false,
        service_worker: false,
        wake_lock: true,
        mediacaps: {}
      }),
      getFreeBytes: async () => 1024 * 1024 * 1024,
      getCpuUsage: async () => 10,
      getMemoryUsage: async () => 20
    };

    let rotatedTokenReceived: string | null = null;
    const telemetryPlaceholder = { recordEvent: async () => {} } as unknown as TelemetryManager;
    const cmdHandler = new CommandHandler(telemetryPlaceholder, {
      onTokenRotate: async (newTok: string) => {
        rotatedTokenReceived = newTok;
        signer.setDeviceToken(newTok);
        await storage.setItem('player_config', JSON.stringify({ deviceId: regBody.device_id, deviceToken: newTok }));
      }
    });

    const conn = new ConnectionManager(
      netAdapter,
      clock,
      signer,
      deviceInfo,
      serverUrl,
      regBody.device_id,
      {
        onCommand: async (payload) => {
          await cmdHandler.executeCommand(payload);
        }
      },
      { rng: () => 0 }
    );
    cleanups.push(() => conn.stop());
    conn.start();

    // Tunggu welcome + session_id
    await new Promise((r) => setTimeout(r, 200));
    expect(conn.getSessionId()).toBeTruthy();

    // Kirim 2 pesan WS -> seq harus naik monoton (1, 2)
    conn.sendWsMessage('heartbeat', { state: 'playing', manifest_version: 'v2' });
    conn.sendWsMessage('heartbeat', { state: 'playing', manifest_version: 'v2' });
    const hbFrames = sentFrames.filter((f) => f.t === 'heartbeat');
    expect(hbFrames).toHaveLength(2);
    expect(hbFrames[0].seq).toBe(1);
    expect(hbFrames[1].seq).toBe(2);

    // 4. Server merotasi token via POST /api/v1/screens/screen-lobby-01/rotate-token -> klien menerima & memakai token baru
    const rotRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/rotate-token',
      headers: adminHeaders
    });
    expect(rotRes.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 200));
    expect(rotatedTokenReceived).toBeTruthy();
    expect(rotatedTokenReceived).not.toBe(initialToken);

    // Konfirmasi pemakaian token baru di server -> 200 OK
    const checkHeaders = await signer.buildSignedRestHeaders('GET', '/api/v1/player/check', '');
    const checkNew = await fetch(`${serverUrl}/api/v1/player/check`, { headers: checkHeaders });
    expect(checkNew.status).toBe(200);
  });
});
