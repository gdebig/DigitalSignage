import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServerSim } from '../server-sim/src/index.js';
import {
  PlayerCore,
  LockManager,
  ClockManager,
  ConnectionManager,
  SignerManager,
  type NetAdapter,
  type KeyStoreAdapter,
  type StorageAdapter,
  type DeviceInfoAdapter,
  type AuthStatus
} from '../../packages/player-core/src/index.js';
import { signP1363, type Capabilities } from '../../packages/protocol/src/index.js';
import { buildApp } from '../../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../../signage-server/apps/server/src/config/index.js';

const requireFromSim = createRequire(new URL('../server-sim/package.json', import.meta.url));
const WsClient = requireFromSim('ws') as new (url: string) => any;

const NODE_ROOT = resolve(import.meta.dirname, '../..');
const KIOSK_SCRIPT = resolve(NODE_ROOT, 'deploy/linux/signage-kiosk.sh');

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    try {
      await fn();
    } catch {
      // abaikan error pembersihan
    }
  }
});

function createNodeAdapters() {
  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  const kv = new Map<string, string>();
  const assets = new Map<string, Uint8Array>();

  const storage: StorageAdapter = {
    getItem: async (k) => kv.get(k) ?? null,
    setItem: async (k, v) => {
      kv.set(k, v);
    },
    removeItem: async (k) => {
      kv.delete(k);
    },
    saveAsset: async (sha, data) => {
      assets.set(sha, data);
      return `/local/assets/${sha}`;
    },
    getAssetUri: async (sha) => (assets.has(sha) ? `/local/assets/${sha}` : null),
    hasAsset: async (sha) => assets.has(sha),
    listAssets: async () => Array.from(assets.keys()),
    deleteAsset: async (sha) => {
      assets.delete(sha);
    }
  };

  const keyStore: KeyStoreAdapter = {
    getPublicKeyJwk: async () => deviceJwk,
    signP1363: async (data) => signP1363(deviceKeys.privateKey, data)
  };

  const net: NetAdapter = {
    fetch: async (url, init) => {
      const res = await fetch(url, {
        method: init?.method ?? 'GET',
        headers: init?.headers,
        body: init?.body
      });
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        headers,
        json: async () => JSON.parse(buf.toString('utf8')),
        text: async () => buf.toString('utf8'),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      };
    },
    createWebSocket: (url) => {
      const ws = new WsClient(url);
      const wrapped: any = {
        send: (data: string) => ws.send(data),
        close: (code?: number, reason?: string) => ws.close(code, reason),
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null
      };
      ws.on('open', () => wrapped.onopen?.());
      ws.on('message', (data: Buffer) => wrapped.onmessage?.({ data: data.toString('utf8') }));
      ws.on('close', (code: number, reason: Buffer) =>
        wrapped.onclose?.({ code, reason: reason?.toString('utf8') || '' })
      );
      ws.on('error', (err: Error) => wrapped.onerror?.(err));
      return wrapped;
    }
  };

  const deviceInfo: DeviceInfoAdapter = {
    getCapabilities: (): Capabilities => ({
      codecs: ['h264'],
      max_resolution: [1920, 1080],
      audio_out: 'hdmi',
      hls: true,
      webrtc: false,
      service_worker: false,
      wake_lock: false,
      mediacaps: {}
    }),
    getPlatform: () => 'linux-x86_64',
    getMode: () => 'web',
    getAppVersion: () => '1.0.0',
    getFreeBytes: async () => 10_000_000_000,
    getCpuUsage: async () => 10,
    getMemoryUsage: async () => 25
  };

  return { deviceKeys, deviceJwk, kv, assets, storage, keyStore, net, deviceInfo };
}

async function startRealServer(storageDir: string): Promise<{ app: FastifyInstance; baseUrl: string }> {
  const config = loadConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    STORAGE_DIR: storageDir,
    COOKIE_SECRET: 'fault-test-cookie-secret-minimum-32-characters-long'
  });
  const app = buildApp(config);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const mediaService = (app as any).mediaService;
  mediaService.saveUploadedBuffer('fault-sample.mp4', Buffer.from('REAL-SERVER-FAULT-MEDIA'), 'video/mp4');
  cleanupFns.push(async () => {
    try {
      (app as any).realtimeService?.close();
    } catch {}
    app.server.closeAllConnections?.();
    await app.close();
  });
  return { app, baseUrl: address };
}

async function pairDeviceOnRealServer(
  app: FastifyInstance,
  baseUrl: string,
  node: ReturnType<typeof createNodeAdapters>,
  nodeName = 'Fault-Node-01'
) {
  const pinVerifier = await LockManager.createVerifier('654321');
  const regRes = await node.net.fetch(`${baseUrl}/api/v1/player/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      node_name: nodeName,
      pin_verifier: pinVerifier,
      public_key: node.deviceJwk,
      platform: 'linux-x86_64',
      mode: 'web',
      version: '1.0.0',
      capabilities: node.deviceInfo.getCapabilities()
    })
  });
  expect(regRes.status).toBe(201);
  const regData = await regRes.json();

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: 'admin', password: 'Admin123456!' }
  });
  expect(loginRes.statusCode).toBe(200);
  const sessionCookie = loginRes.cookies.find((c: any) => c.name === '__Host-session');
  const csrf = loginRes.json().csrf_token;

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/v1/screens/screen-lobby-01/pair',
    headers: {
      cookie: `__Host-session=${sessionCookie!.value}`,
      'x-csrf-token': csrf
    },
    payload: { code: regData.pairing_code }
  });
  expect(pairRes.statusCode).toBe(200);

  const pollRes = await node.net.fetch(`${baseUrl}/api/v1/player/pairing/${regData.device_id}`, {
    method: 'GET',
    headers: { Authorization: `Poll ${regData.poll_token}` }
  });
  expect(pollRes.status).toBe(200);
  const pollData = await pollRes.json();
  expect(pollData.status).toBe('paired');

  return {
    deviceId: regData.device_id as string,
    deviceToken: pollData.device_token as string,
    serverSigningKeys: pollData.server_signing_keys
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  pollMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timeout (${timeoutMs} ms) menunggu kondisi: ${label}`);
}

describe('N0-9 — Suite Injeksi Galat Node (T-18, T-20, T-21, T-22, T-23, T-25)', () => {
  it('T-18: jam node +1 jam pulih otomatis via 401 clock_skew (server-sim) & /healthz bootstrap (server nyata) tanpa menghapus identitas', async () => {
    // 1. Terhadap server-sim --fault clock_skew (tanpa bootstrap /healthz lebih dulu)
    const sim = createServerSim({ fault: 'clock_skew', clockOffsetMs: 0 });
    const simUrl = await sim.app.listen({ port: 0, host: '127.0.0.1' });
    cleanupFns.push(async () => {
      sim.app.server.closeAllConnections?.();
      await sim.app.close();
    });

    const nodeSim = createNodeAdapters();
    await nodeSim.storage.setItem(
      'player_config',
      JSON.stringify({ deviceId: 'dev-t18', deviceToken: 'sim_dev_token_valid', serverUrl: simUrl })
    );

    const playerSim = new PlayerCore(nodeSim.net, nodeSim.keyStore, nodeSim.storage, nodeSim.deviceInfo, {
      serverUrl: simUrl,
      nodeName: 'Node-T18-Sim',
      deviceId: 'dev-t18',
      deviceToken: 'sim_dev_token_valid',
      nowProvider: () => Date.now() + 60 * 60 * 1000, // +1 jam
      bootJitterMaxSeconds: 0
    });
    playerSim.signer.setServerSigningKeys([sim.keyInfo]);
    cleanupFns.push(() => playerSim.stop());

    const okSim = await playerSim.sync.syncManifest();
    expect(okSim).toBe(true);
    expect(playerSim.getAuthStatus()).toBe('OK');
    expect(playerSim.clock.isSynchronized()).toBe(true);
    expect(Math.abs(playerSim.clock.getOffsetMs() + 3_600_000)).toBeLessThan(10_000);
    expect(await nodeSim.storage.getItem('player_config')).not.toBeNull();

    // 2. Terhadap signage-server nyata dengan boot +1 jam via bootstrapFromHealthz
    const tmpDir = mkdtempSync(join(tmpdir(), 'signage-t18-srv-'));
    cleanupFns.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const { app, baseUrl } = await startRealServer(tmpDir);

    const nodeReal = createNodeAdapters();
    const creds = await pairDeviceOnRealServer(app, baseUrl, nodeReal, 'Node-T18-Real');
    await nodeReal.storage.setItem(
      'player_config',
      JSON.stringify({ deviceId: creds.deviceId, deviceToken: creds.deviceToken, serverUrl: baseUrl })
    );

    const playerReal = new PlayerCore(nodeReal.net, nodeReal.keyStore, nodeReal.storage, nodeReal.deviceInfo, {
      serverUrl: baseUrl,
      nodeName: 'Node-T18-Real',
      deviceId: creds.deviceId,
      deviceToken: creds.deviceToken,
      nowProvider: () => Date.now() + 60 * 60 * 1000, // +1 jam
      bootJitterMaxSeconds: 0
    });
    playerReal.signer.setServerSigningKeys(creds.serverSigningKeys);
    cleanupFns.push(() => playerReal.stop());

    await playerReal.clock.bootstrapFromHealthz(baseUrl, nodeReal.net, nodeReal.storage);
    const okReal = await playerReal.sync.syncManifest();
    expect(okReal).toBe(true);
    expect(playerReal.getAuthStatus()).toBe('OK');
    expect(playerReal.sync.getActiveManifest()).not.toBeNull();
    expect(await nodeReal.storage.getItem('player_config')).not.toBeNull();
  }, 20_000);

  it('T-20: server DB kosong (device_not_found) tetap menayangkan cache, mempertahankan identitas utuh, dan mendukung pair ulang manual', async () => {
    // 1. Jalankan terhadap server nyata: pair → sync manifest ke cache → restart server dengan DB kosong baru
    const dir1 = mkdtempSync(join(tmpdir(), 'signage-t20-db1-'));
    const dir2 = mkdtempSync(join(tmpdir(), 'signage-t20-db2-'));
    cleanupFns.push(() => rmSync(dir1, { recursive: true, force: true }));
    cleanupFns.push(() => rmSync(dir2, { recursive: true, force: true }));

    const srv1 = await startRealServer(dir1);
    const node = createNodeAdapters();
    const creds = await pairDeviceOnRealServer(srv1.app, srv1.baseUrl, node, 'Node-T20');

    const initialConfigJson = JSON.stringify({
      deviceId: creds.deviceId,
      deviceToken: creds.deviceToken,
      serverUrl: srv1.baseUrl
    });
    await node.storage.setItem('player_config', initialConfigJson);

    const statuses: AuthStatus[] = [];
    const player = new PlayerCore(node.net, node.keyStore, node.storage, node.deviceInfo, {
      serverUrl: srv1.baseUrl,
      nodeName: 'Node-T20',
      deviceId: creds.deviceId,
      deviceToken: creds.deviceToken,
      bootJitterMaxSeconds: 0
    });
    player.signer.setServerSigningKeys(creds.serverSigningKeys);
    player.setOnAuthStatusChange((s) => statuses.push(s));
    cleanupFns.push(() => player.stop());

    expect(await player.sync.syncManifest()).toBe(true);
    const cachedVersion = player.sync.getActiveManifest()!.version;
    expect(cachedVersion).toBeTruthy();

    // 2. Server baru dengan DB kosong (device_not_found) + uji terhadap server-sim --fault device_not_found
    const simEmpty = createServerSim({ fault: 'device_not_found' });
    const simEmptyUrl = await simEmpty.app.listen({ port: 0, host: '127.0.0.1' });
    cleanupFns.push(async () => {
      simEmpty.app.server.closeAllConnections?.();
      await simEmpty.app.close();
    });

    // Buat instance player yang memuat cache dari storage sama namun menunjuk server DB kosong
    const playerAfterWipe = new PlayerCore(node.net, node.keyStore, node.storage, node.deviceInfo, {
      serverUrl: simEmptyUrl,
      nodeName: 'Node-T20',
      deviceId: creds.deviceId,
      deviceToken: creds.deviceToken,
      bootJitterMaxSeconds: 0
    });
    playerAfterWipe.signer.setServerSigningKeys(creds.serverSigningKeys);
    const wipeStatuses: AuthStatus[] = [];
    playerAfterWipe.setOnAuthStatusChange((s) => wipeStatuses.push(s));
    cleanupFns.push(() => playerAfterWipe.stop());

    await playerAfterWipe.sync.init(); // muat manifest cache
    expect(playerAfterWipe.sync.getActiveManifest()?.version).toBe(cachedVersion);

    const syncAfterEmpty = await playerAfterWipe.sync.syncManifest();
    expect(syncAfterEmpty).toBe(false);
    expect(playerAfterWipe.getAuthStatus()).toBe('IDENTITY_UNKNOWN');
    expect(wipeStatuses).toContain('IDENTITY_UNKNOWN');
    // Konten cache tetap tayang & identitas TIDAK dihapus
    expect(playerAfterWipe.sync.getActiveManifest()?.version).toBe(cachedVersion);
    expect(await node.storage.getItem('player_config')).toBe(initialConfigJson);

    // 3. Pair ulang manual ke server DB baru (dir2) berhasil memulihkan status OK
    const srv2 = await startRealServer(dir2);
    const newCreds = await pairDeviceOnRealServer(srv2.app, srv2.baseUrl, node, 'Node-T20-Repaired');
    const playerRepaired = new PlayerCore(node.net, node.keyStore, node.storage, node.deviceInfo, {
      serverUrl: srv2.baseUrl,
      nodeName: 'Node-T20-Repaired',
      deviceId: newCreds.deviceId,
      deviceToken: newCreds.deviceToken,
      bootJitterMaxSeconds: 0
    });
    playerRepaired.signer.setServerSigningKeys(newCreds.serverSigningKeys);
    cleanupFns.push(() => playerRepaired.stop());

    expect(await playerRepaired.sync.syncManifest()).toBe(true);
    expect(playerRepaired.getAuthStatus()).toBe('OK');
  }, 25_000);

  it('T-21: kill -9 berulang 3× berturut-turut pada peramban kiosk pulih otomatis ≤ 10 dtk tiap siklus tanpa dialog crash', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'signage-t21-kiosk-'));
    cleanupFns.push(() => rmSync(tempDir, { recursive: true, force: true }));

    const profileDir = join(tempDir, 'chromium-profile');
    const defaultDir = join(profileDir, 'Default');
    mkdirSync(defaultDir, { recursive: true });

    const launchLog = join(tempDir, 'launches.log');
    const pidFile = join(tempDir, 'current-browser.pid');
    const fakeBrowser = join(tempDir, 'mock-chromium.sh');

    writeFileSync(
      fakeBrowser,
      [
        '#!/usr/bin/env bash',
        'set -u',
        `echo "$$" > "${pidFile}"`,
        `echo "LAUNCH $$ $(date +%s%3N)" >> "${launchLog}"`,
        `touch "${profileDir}/SingletonLock"`,
        `printf '{"profile":{"exited_cleanly": false, "exit_type": "Crashed"}}\\n' > "${defaultDir}/Preferences"`,
        'trap "exit 0" TERM INT',
        'sleep 60 &',
        'wait $!'
      ].join('\n')
    );
    chmodSync(fakeBrowser, 0o755);

    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>OK</body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanupFns.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const kiosk: ChildProcess = spawn('bash', [KIOSK_SCRIPT], {
      env: {
        ...process.env,
        SIGNAGE_PLAYER_URL: `http://127.0.0.1:${port}/`,
        SIGNAGE_CHROMIUM_PROFILE: profileDir,
        SIGNAGE_BROWSER_BIN: fakeBrowser,
        SIGNAGE_WAIT_TIMEOUT_S: '10',
        SIGNAGE_RESTART_DELAY_S: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cleanupFns.push(() => {
      if (kiosk.exitCode === null) {
        try {
          kiosk.kill('SIGKILL');
        } catch {}
      }
    });

    const getLaunchLines = () =>
      existsSync(launchLog) ? readFileSync(launchLog, 'utf8').trim().split('\n').filter(Boolean) : [];

    // Tunggu launch awal (#1)
    await waitFor(() => getLaunchLines().length >= 1, 5000, 'launch #1');

    // Lakukan 3× kill -9 berturut-turut dan ukur waktu relaunch masing-masing ≤ 10 dtk
    for (let cycle = 1; cycle <= 3; cycle++) {
      const targetPid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      expect(Number.isInteger(targetPid) && targetPid > 0).toBe(true);

      const tKill = Date.now();
      process.kill(targetPid, 'SIGKILL');

      await waitFor(() => getLaunchLines().length >= cycle + 1, 10_000, `relaunch setelah kill -9 #${cycle}`);
      const recoveryMs = Date.now() - tKill;
      expect(recoveryMs).toBeLessThanOrEqual(10_000);
    }

    expect(getLaunchLines().length).toBeGreaterThanOrEqual(4);

    // Hentikan wrapper dengan SIGTERM dan pastikan keluar bersih
    const exitCodePromise = new Promise<number | null>((resolveExit) => {
      kiosk.once('exit', (code) => resolveExit(code));
    });
    kiosk.kill('SIGTERM');
    const exitCode = await exitCodePromise;
    expect(exitCode).toBe(0);
  }, 25_000);

  it('T-22: reconnect WebSocket cepat (<25 dtk) saat soket lama masih terbuka menggantikan soket (4000 replaced) dan mengirim manifest.changed & perintah ke soket baru', async () => {
    // A. Terhadap server-sim
    const sim = createServerSim({ fault: 'none' });
    const simUrl = await sim.app.listen({ port: 0, host: '127.0.0.1' });
    cleanupFns.push(async () => {
      sim.app.server.closeAllConnections?.();
      await sim.app.close();
    });
    const simWsUrl = simUrl.replace(/^http:/, 'ws:') + '/ws/player';

    const openSimSocket = async (deviceId: string) => {
      const ws = new WsClient(simWsUrl);
      const msgs: any[] = [];
      const closed: { code?: number; reason?: string } = {};
      ws.on('message', (raw: Buffer) => msgs.push(JSON.parse(raw.toString('utf8'))));
      ws.on('close', (code: number, reason: Buffer) => {
        closed.code = code;
        closed.reason = reason?.toString('utf8') || '';
      });
      await new Promise<void>((res, rej) => {
        ws.once('open', () => res());
        ws.once('error', rej);
      });
      cleanupFns.push(() => {
        try {
          ws.close();
        } catch {}
      });
      ws.send(
        JSON.stringify({
          v: 1,
          t: 'hello',
          id: `h-${Date.now()}-${Math.random()}`,
          ts: Date.now(),
          p: { device_id: deviceId, ts: Math.floor(Date.now() / 1000), nonce: `n-${Math.random()}`, sig: 's' }
        })
      );
      await waitFor(() => msgs.some((m) => m.t === 'welcome'), 3000, 'sim welcome');
      return { ws, msgs, closed };
    };

    const simA = await openSimSocket('dev-t22-sim');
    // Buka soket B tanpa menutup soket A
    const simB = await openSimSocket('dev-t22-sim');

    await waitFor(() => simA.closed.code === 4000, 3000, 'sim socket A closed with 4000');
    expect(simA.closed.reason).toBe('replaced');

    sim.broadcastManifestChanged('sim-manifest-v2');
    await waitFor(
      () => simB.msgs.some((m) => m.t === 'manifest.changed' && m.p?.version === 'sim-manifest-v2'),
      3000,
      'manifest.changed on sim socket B'
    );

    // B. Terhadap signage-server nyata
    const tmpDir = mkdtempSync(join(tmpdir(), 'signage-t22-srv-'));
    cleanupFns.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const { app, baseUrl } = await startRealServer(tmpDir);
    const node = createNodeAdapters();
    const creds = await pairDeviceOnRealServer(app, baseUrl, node, 'Node-T22-Real');

    const clock = new ClockManager();
    const signer = new SignerManager(node.keyStore, clock, creds.deviceId, creds.deviceToken);
    const realWsUrl = baseUrl.replace(/^http:/, 'ws:') + '/ws/player';

    const openRealSocket = async () => {
      const ws = new WsClient(realWsUrl);
      const msgs: any[] = [];
      const closed: { code?: number; reason?: string } = {};
      ws.on('message', (raw: Buffer) => msgs.push(JSON.parse(raw.toString('utf8'))));
      ws.on('close', (code: number, reason: Buffer) => {
        closed.code = code;
        closed.reason = reason?.toString('utf8') || '';
      });
      await new Promise<void>((res, rej) => {
        ws.once('open', () => res());
        ws.once('error', rej);
      });
      cleanupFns.push(() => {
        try {
          ws.close();
        } catch {}
      });
      const tsSec = Math.floor(Date.now() / 1000);
      const nonce = `t22-nonce-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const sig = await node.keyStore.signP1363(`${creds.deviceId}\n${tsSec}\n${nonce}`);
      const helloPayload = {
        device_id: creds.deviceId,
        ts: tsSec,
        nonce,
        sig,
        player_version: '1.0.0',
        platform: 'linux-x86_64',
        mode: 'web',
        capabilities: node.deviceInfo.getCapabilities()
      };
      ws.send(
        JSON.stringify({
          v: 1,
          t: 'hello',
          id: `hello-${Date.now()}-${Math.random()}`,
          ts: Date.now(),
          p: helloPayload
        })
      );
      await waitFor(() => msgs.some((m) => m.t === 'welcome'), 3000, 'real server welcome');
      return { ws, msgs, closed };
    };

    const realA = await openRealSocket();
    const realB = await openRealSocket();

    await waitFor(() => realA.closed.code === 4000, 3000, 'real socket A closed with 4000');
    expect(realA.closed.reason).toBe('replaced');

    const realtimeService = (app as any).realtimeService;
    realtimeService.notifyManifestChanged('screen-lobby-01', 'v-t22-new');
    realtimeService.sendCommand('screen-lobby-01', 'cmd.reload', { source: 't22' });

    await waitFor(
      () =>
        realB.msgs.some((m) => m.t === 'manifest.changed' && m.p?.version === 'v-t22-new') &&
        realB.msgs.some((m) => m.t === 'cmd.reload'),
      3000,
      'manifest.changed and cmd.reload on real socket B'
    );
  }, 25_000);

  it('T-23: 50 node menyala bersamaan menyebarkan koneksi awal dalam rentang boot jitter 0..15 dtk', async () => {
    vi.useFakeTimers();
    try {
      const clock = new ClockManager();
      const connectTimesMs: number[] = [];
      const managers: ConnectionManager[] = [];

      const dummySigner = {
        signHelloPayload: async () => ({
          device_id: 'dev',
          ts: 1,
          nonce: 'n',
          sig: 's',
          player_version: '1.0.0',
          platform: 'linux',
          mode: 'web',
          capabilities: {}
        })
      } as any;
      const dummyInfo = {
        getAppVersion: () => '1.0.0',
        getPlatform: () => 'linux',
        getMode: () => 'web',
        getCapabilities: () => ({})
      } as any;

      const t0 = Date.now();
      for (let i = 0; i < 50; i++) {
        const net = {
          fetch: async () => ({ status: 200, headers: {}, json: async () => ({}), text: async () => '' }),
          createWebSocket: () => {
            connectTimesMs.push(Date.now() - t0);
            return { send: () => {}, close: () => {} };
          }
        } as any;
        const rng = () => i / 50;
        const cm = new ConnectionManager(
          net,
          clock,
          dummySigner,
          dummyInfo,
          'http://127.0.0.1:3000',
          `dev-t23-${i}`,
          {},
          { rng, bootJitterMaxSeconds: 15 }
        );
        managers.push(cm);
        cm.start();
      }

      // Pada t=0 hanya 1 node (rng=0) yang langsung terhubung — tidak terjadi serbuan serentak 50 node
      expect(connectTimesMs.length).toBeLessThanOrEqual(2);

      await vi.advanceTimersByTimeAsync(15_500);
      for (const cm of managers) cm.stop();

      expect(connectTimesMs).toHaveLength(50);
      const minMs = Math.min(...connectTimesMs);
      const maxMs = Math.max(...connectTimesMs);
      expect(minMs).toBeGreaterThanOrEqual(0);
      expect(maxMs).toBeLessThanOrEqual(15_000);
      expect(maxMs - minMs).toBeGreaterThanOrEqual(14_000);
      expect(new Set(connectTimesMs).size).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it('T-25: manifest yang dimodifikasi 1 bit ditolak, mencatat manifest_reject, dan manifest valid lama tetap tayang', async () => {
    const sim = createServerSim({ fault: 'none' });
    const simUrl = await sim.app.listen({ port: 0, host: '127.0.0.1' });
    cleanupFns.push(async () => {
      sim.app.server.closeAllConnections?.();
      await sim.app.close();
    });

    const node = createNodeAdapters();
    const recordedEvents: Array<{ kind: string; detail: any }> = [];

    const player = new PlayerCore(node.net, node.keyStore, node.storage, node.deviceInfo, {
      serverUrl: simUrl,
      nodeName: 'Node-T25',
      deviceId: 'dev-t25',
      deviceToken: 'sim_dev_token_valid',
      bootJitterMaxSeconds: 0
    });
    player.signer.setServerSigningKeys([sim.keyInfo]);
    const origRecord = player.telemetry.recordEvent.bind(player.telemetry);
    player.telemetry.recordEvent = async (kind: any, detail: any = {}) => {
      recordedEvents.push({ kind, detail });
      return origRecord(kind, detail);
    };
    cleanupFns.push(() => player.stop());

    // 1. Sinkronkan manifest v1 yang valid
    expect(await player.sync.syncManifest()).toBe(true);
    expect(player.sync.getActiveManifest()?.version).toBe('sim-manifest-v1');
    expect(player.scheduler.getCurrentItem()?.id).toBe('asset-item-1');

    // 2. Ubah versi ke v2 dan aktifkan korupsi 1 bit pada payload manifest yang ditandatangani
    sim.setManifestVersion('sim-manifest-v2-tampered');
    sim.setTamperManifest(true);

    const tamperedOk = await player.sync.syncManifest();
    expect(tamperedOk).toBe(false);
    // Manifest lama tetap aktif dan tetap tayang di scheduler
    expect(player.sync.getActiveManifest()?.version).toBe('sim-manifest-v1');
    expect(player.scheduler.getCurrentItem()?.id).toBe('asset-item-1');
    expect(recordedEvents.some((e) => e.kind === 'manifest_reject')).toBe(true);
  }, 20_000);
});
