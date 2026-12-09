import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { signManifestObject, signP1363, type Manifest } from '../packages/protocol/src/index.js';
import { PlayerCore, redactNodeSecrets } from '../packages/player-core/src/index.js';
import { HostEventQueue } from '../apps/host/src/event-queue.js';
import { buildApp } from '../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../signage-server/apps/server/src/config/index.js';

const NODE_ROOT = resolve(import.meta.dirname, '..');

describe('SN1-10 — Log/Telemetri Aman (ND-18), Pencurian Node (SEC-T44) & Gerbang K1 Node', () => {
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

  function makeDeviceInfo() {
    return {
      getAppVersion: () => '1.2.0',
      getPlatform: () => 'linux-arm64',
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
      getCpuUsage: async () => 12,
      getMemoryUsage: async () => 30
    };
  }

  it('ND-18: redacts tokens, PINs, host secrets, private keys, and tokenized URLs in redactNodeSecrets & HostEventQueue', () => {
    const dirty = {
      msg: 'Auth failed with Authorization: Device dev_tok_secret999 and url https://cms.local/a?token=abc123&x=1',
      pin: '998877',
      device_token: 'dev_tok_plain123',
      'X-Signage-Host': 'host-secret-256bit',
      jwk: { kty: 'EC', crv: 'P-256', x: 'pubX', y: 'pubY', d: 'SUPER_PRIVATE_D' },
      pem: '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMG\n-----END PRIVATE KEY-----',
      safe: 'lobby-screen-01'
    };

    const cleaned = redactNodeSecrets(dirty) as any;
    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain('dev_tok_secret999');
    expect(serialized).not.toContain('dev_tok_plain123');
    expect(serialized).not.toContain('abc123');
    expect(serialized).not.toContain('998877');
    expect(serialized).not.toContain('host-secret-256bit');
    expect(serialized).not.toContain('SUPER_PRIVATE_D');
    expect(serialized).not.toContain('MIGHAgEAMBMG');
    expect(cleaned.safe).toBe('lobby-screen-01');

    // HostEventQueue wajib menyensor rahasia sebelum ditulis ke events/queue.jsonl
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-sn1-10-q-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const queue = new HostEventQueue(stateDir, 1000);
    queue.enqueue({
      id: 'ev-secret-1',
      ts: Date.now(),
      payload: { kind: 'net_change', detail: dirty }
    });
    const rawDisk = readFileSync(queue.queuePath, 'utf8');
    expect(rawDisk).not.toContain('dev_tok_secret999');
    expect(rawDisk).not.toContain('998877');
    expect(rawDisk).not.toContain('host-secret-256bit');
    expect(rawDisk).not.toContain('SUPER_PRIVATE_D');
  });

  it('ND-18: disables cmd.screenshot when policy.screenshots is false and rejects oversized (>2 MiB) screenshots', async () => {
    const storage = makeMemoryStorage();
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubJwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
    const keyStore = {
      getPublicKeyJwk: async () => pubJwk,
      signP1363: async (d: string | Uint8Array) => signP1363(privateKey, d)
    };
    const uploads: any[] = [];
    const net = {
      fetch: async (url: string, init?: any) => {
        if (url.includes('/uploads')) {
          uploads.push(init?.body);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      createWebSocket: () => ({ close() {}, send() {}, readyState: 3 }) as any
    };

    let captureCalls = 0;
    let fakeCaptureResult: string | null = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const player = new PlayerCore(net, keyStore, storage, makeDeviceInfo(), {
      serverUrl: 'https://cms.local',
      nodeName: 'Sensitive-Room',
      deviceId: 'dev-sens-1',
      deviceToken: 'dev_tok_sens',
      commandCallbacks: {
        onScreenshot: async () => {
          captureCalls += 1;
          return fakeCaptureResult;
        }
      }
    });

    const baseManifest: Omit<Manifest, 'sig'> = {
      version: 'v-sens-1',
      screen: { name: 'Room-1', orientation: 'landscape', timezone: 'UTC' },
      root: 'pl-1',
      items: { 'pl-1': { id: 'pl-1', type: 'playlist', priority: 1, children: [] } },
      assets: {},
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      policy: {
        domain_allowlist: [],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 0,
        free_space_min: '1GB',
        screenshots: false
      },
      keys: [{ kid: 'k1', jwk: pubJwk }]
    };
    const signedNoShot = signManifestObject(privateKey, baseManifest, 'k1');
    player.signer.setServerSigningKeys([{ kid: 'k1', jwk: pubJwk }]);
    // Aktifkan manifest melalui sync active manifest
    (player.sync as any).activeManifest = signedNoShot;

    await player.command.executeCommand({ cmd: 'cmd.screenshot' });
    expect(captureCalls).toBe(0);
    expect(uploads).toHaveLength(0);

    // Saat policy.screenshots = true tetapi payload > 2 MiB -> tidak diunggah
    const signedAllowShot = signManifestObject(
      privateKey,
      { ...baseManifest, version: 'v-sens-2', policy: { ...baseManifest.policy, screenshots: true } },
      'k1'
    );
    (player.sync as any).activeManifest = signedAllowShot;
    fakeCaptureResult = 'data:image/jpeg;base64,' + 'A'.repeat(3 * 1024 * 1024);
    await player.command.executeCommand({ cmd: 'cmd.screenshot' });
    expect(captureCalls).toBe(1);
    expect(uploads).toHaveLength(0);
  });

  it('SEC-T44: revoking a stolen node in CMS disconnects WS <= 2s (bye:revoked), stops scheduler, and denies further REST calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sect44-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sect44-cookie-secret-minimum-32-chars-long'
    });
    const serverApp = buildApp(config);
    await serverApp.ready();
    const serverUrl = await serverApp.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      (serverApp as any).realtimeService?.close();
      await serverApp.close();
    });

    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubJwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
    const keyStore = {
      getPublicKeyJwk: async () => pubJwk,
      signP1363: async (d: string | Uint8Array) => signP1363(privateKey, d)
    };
    const storage = makeMemoryStorage();

    // Register & pair
    const regRes = await fetch(`${serverUrl}/api/v1/player/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        node_name: 'Stolen-Node',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-arm64',
        mode: 'host',
        version: '1.2.0',
        capabilities: makeDeviceInfo().getCapabilities()
      })
    });
    const regBody: any = await regRes.json();

    const loginRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token;
    const adminHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    const pairRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: adminHeaders,
      payload: { code: regBody.pairing_code, fingerprint: regBody.key_fingerprint }
    });
    expect(pairRes.statusCode).toBe(200);

    const pollRes = await fetch(`${serverUrl}/api/v1/player/pairing/${regBody.device_id}`, {
      headers: { Authorization: `Poll ${regBody.poll_token}` }
    });
    const pollBody: any = await pollRes.json();

    const net = {
      fetch: (u: string, i?: any) => fetch(u, i),
      createWebSocket: (u: string, protocols?: string | string[]) => new globalThis.WebSocket(u, protocols) as any
    };

    const player = new PlayerCore(net, keyStore, storage, makeDeviceInfo(), {
      serverUrl,
      nodeName: 'Stolen-Node',
      deviceId: regBody.device_id,
      deviceToken: pollBody.device_token,
      serverSigningKeys: pollBody.server_signing_keys,
      bootJitterMaxSeconds: 0,
      rng: () => 0
    });
    cleanups.push(() => player.stop());

    let revokedAtMs: number | null = null;
    player.setOnAuthStatusChange((status) => {
      if (status === 'REVOKED') {
        revokedAtMs = Date.now();
      }
    });

    await player.start();
    // Tunggu tersambung WS
    await new Promise((r) => setTimeout(r, 250));
    expect(player.connection.isConnected()).toBe(true);

    // Admin mencabut node yang dicuri -> harus kehilangan akses <= 2 dtk!
    const revokeStartMs = Date.now();
    const unpairRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/unpair',
      headers: adminHeaders
    });
    expect(unpairRes.statusCode).toBe(200);

    const deadline = Date.now() + 2000;
    while (revokedAtMs === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(revokedAtMs).not.toBeNull();
    expect(revokedAtMs! - revokeStartMs).toBeLessThanOrEqual(2000);
    expect(player.getAuthStatus()).toBe('REVOKED');
    expect(player.connection.isConnected()).toBe(false);

    // Kontak REST berikutnya wajib ditolak 401
    const headers = await player.signer.buildSignedRestHeaders('GET', '/api/v1/player/check', '');
    const checkRes = await fetch(`${serverUrl}/api/v1/player/check`, { headers });
    expect(checkRes.status).toBe(401);
  });

  it('Gate K1 Node: reports/k1-A.md, reports/k1-B.md, and full pnpm test:security matrix exist', () => {
    const reportA = resolve(NODE_ROOT, 'reports/k1-A.md');
    const reportB = resolve(NODE_ROOT, 'reports/k1-B.md');
    expect(existsSync(reportA)).toBe(true);
    expect(existsSync(reportB)).toBe(true);

    const contentA = readFileSync(reportA, 'utf8');
    const contentB = readFileSync(reportB, 'utf8');
    for (const content of [contentA, contentB]) {
      expect(content).toContain('SEC-T30');
      expect(content).toContain('SEC-T40');
      expect(content).toContain('SEC-T44');
      expect(content).toContain('lynis');
    }

    const pkg = JSON.parse(readFileSync(resolve(NODE_ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:security']).toContain('test/security.test.ts');
    expect(pkg.scripts['test:security']).toContain('test/safe-telemetry-gate-k1.test.ts');
    expect(pkg.scripts['test:security']).toContain('test/systemd-sandbox.test.ts');
  });
});
