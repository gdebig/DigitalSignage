import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type WebSocketType from 'ws';
import {
  formatRestStringToSign,
  signP1363,
  type WsEnvelope
} from '../../packages/protocol/src/index.js';
import { buildApp } from '../../apps/server/src/app.js';
import type { Config } from '../../apps/server/src/config/index.js';
import { Database } from '../../apps/server/src/db/database.js';
import type { RealtimeService } from '../../apps/server/src/realtime/service.js';
import { hashDeviceToken } from '../../apps/server/src/security/secrets.js';

const serverRequire = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const WebSocket: typeof WebSocketType = serverRequire('ws');

const SERVER_DIST_ENTRY = fileURLToPath(new URL('../../apps/server/dist/index.js', import.meta.url));
const FLUSH_VICTIM_ENTRY = fileURLToPath(new URL('./flush-victim.mjs', import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealthz(baseUrl: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function makeSignedHello(
  deviceId: string,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  nonce = randomUUID(),
  ts = Math.floor(Date.now() / 1000)
): WsEnvelope {
  const sig = signP1363(privateKey, `${deviceId}\n${ts}\n${nonce}`);
  return {
    v: 1,
    t: 'hello',
    id: `hello-${nonce}`,
    ts: Date.now(),
    p: {
      device_id: deviceId,
      ts,
      nonce,
      sig,
      player_version: '1.0.0',
      platform: 'linux',
      mode: 'browser',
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

function waitForWsMessage(
  ws: WebSocketType,
  predicate: (msg: WsEnvelope) => boolean,
  timeoutMs = 5000
): Promise<WsEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMsg = (raw: WebSocketType.RawData) => {
      try {
        const msg: WsEnvelope = JSON.parse(raw.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(msg);
        }
      } catch {
        // ignore
      }
    };
    ws.on('message', onMsg);
  });
}

function waitForWsClose(ws: WebSocketType, timeoutMs = 4000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1000, reason: '' });
      return;
    }
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

function openWs(url: string): Promise<WebSocketType> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 5000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function makeTestConfig(storageDir: string): Config {
  return {
    PORT: 0,
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    STORAGE_DIR: storageDir,
    COOKIE_SECRET: 'fault-injection-cookie-secret-32-chars-ok',
    ADMIN_INITIAL_USERNAME: 'admin',
    ADMIN_INITIAL_PASSWORD: 'FaultAdminPassword123!',
    ROOT_CA_FINGERPRINT: '0'.repeat(64),
    TRUST_PROXY: 'false',
    CORS_ALLOWED_ORIGINS: '',
    CLAMAV_REQUIRED: false
  };
}

describe('S0-8 — Server Fault Injection Suite (pnpm test:fault)', () => {
  const dirsToClean: string[] = [];
  const spawnedProcs: ChildProcess[] = [];

  function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
  }

  afterEach(() => {
    while (spawnedProcs.length > 0) {
      const p = spawnedProcs.pop()!;
      if (p.exitCode === null && !p.killed) {
        try {
          p.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  it('1) [T-10 / KS-1] survives SIGKILL (kill -9) during active db.json flushes across repeated crashes without losing committed devices', async () => {
    expect(existsSync(SERVER_DIST_ENTRY)).toBe(true);
    const storageDir = createTempDir('signage-fault-kill9-');

    // Run 3 consecutive SIGKILL cycles during active flush storm
    for (let round = 1; round <= 3; round++) {
      const child = spawn(process.execPath, [FLUSH_VICTIM_ENTRY], {
        env: {
          ...process.env,
          STORAGE_DIR: storageDir,
          VICTIM_MODE: 'seed-and-flush-loop'
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      spawnedProcs.push(child);

      await new Promise<void>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`Victim round ${round} timeout`)), 5000);
        child.stdout!.on('data', (chunk) => {
          out += chunk.toString();
          if (out.includes('FLUSHING')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Victim exited unexpectedly with code ${code}`));
        });
      });

      // Abrupt kill -9 mid-flush!
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      // Immediately boot Database from disk -> MUST succeed with valid data and intact device
      const recovered = new Database(storageDir);
      try {
        expect(recovered.getDeviceById('dev-kill9-committed')).toBeDefined();
        expect(recovered.getScreenById('screen-kill9-committed')?.device_id).toBe('dev-kill9-committed');
      } finally {
        recovered.close();
      }
    }
  }, 20_000);

  it('2) [T-19 / KS-1] real server process recovers from truncated db.json via .bak, and refuses to start (exit != 0) when BOTH are corrupted', async () => {
    expect(existsSync(SERVER_DIST_ENTRY)).toBe(true);
    const storageDir = createTempDir('signage-fault-corrupt-');

    // Seed valid db.json + db.json.bak
    const seedDb = new Database(storageDir, { debounceMs: 5 });
    seedDb.saveDevice({
      id: 'dev-bak-recovery',
      public_key: { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def' },
      token_hash: hashDeviceToken('tok-bak-recovery'),
      platform: 'linux',
      mode: 'browser',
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
      created_at: Date.now()
    });
    seedDb.flush();
    // Second write populates db.json.bak
    seedDb.saveScreen({
      id: 'screen-bak-recovery',
      name: 'Recovered Screen',
      group_id: null,
      group_key: 'general',
      device_id: 'dev-bak-recovery',
      playlist_id: null,
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      status: 'offline',
      created_at: Date.now()
    });
    seedDb.flush();
    seedDb.close();

    // (a) Corrupt primary db.json while .bak is intact -> real server process MUST boot cleanly from .bak
    writeFileSync(join(storageDir, 'db.json'), '{ "users": [TRUNCATED_MID_WRITE');

    const port1 = await getFreePort();
    const serverEnv = {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port1),
      STORAGE_DIR: storageDir,
      COOKIE_SECRET: 'fault-corrupt-test-cookie-secret-32-chars',
      ADMIN_INITIAL_USERNAME: 'admin',
      ADMIN_INITIAL_PASSWORD: 'FaultAdminPassword123!'
    };
    const proc1 = spawn(process.execPath, [SERVER_DIST_ENTRY], {
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    spawnedProcs.push(proc1);

    await waitForHealthz(`http://127.0.0.1:${port1}`);
    const healthRes = await fetch(`http://127.0.0.1:${port1}/healthz`);
    expect(healthRes.status).toBe(200);
    proc1.kill('SIGTERM');
    await new Promise<void>((resolve) => proc1.once('exit', () => resolve()));

    // Verify db.json was restored and device survived
    const verifiedDb = new Database(storageDir);
    expect(verifiedDb.getDeviceById('dev-bak-recovery')).toBeDefined();
    verifiedDb.close();

    // (b) Corrupt BOTH db.json and db.json.bak -> real server process MUST refuse to start (exit != 0)
    writeFileSync(join(storageDir, 'db.json'), '{CORRUPT_PRIMARY');
    writeFileSync(join(storageDir, 'db.json.bak'), '{CORRUPT_BACKUP');

    const port2 = await getFreePort();
    const proc2 = spawn(process.execPath, [SERVER_DIST_ENTRY], {
      env: { ...serverEnv, PORT: String(port2) },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    spawnedProcs.push(proc2);

    let stderr2 = '';
    proc2.stderr!.on('data', (chunk) => {
      stderr2 += chunk.toString();
    });

    const exitCode2 = await new Promise<number | null>((resolve) => {
      proc2.once('exit', (code) => resolve(code));
    });
    expect(exitCode2).not.toBe(0);
    expect(stderr2.length).toBeGreaterThan(0);
  }, 20_000);

  it('3) [T-22 / KS-2] overlapping dual WebSockets replace old socket (4000) and deliver manifest.changed + pending commands to new socket', async () => {
    const storageDir = createTempDir('signage-fault-dualws-');
    const app = buildApp(makeTestConfig(storageDir));
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsUrl = address.replace(/^http/, 'ws') + '/ws/player';

      const db: Database = (app as any).db;
      const realtime: RealtimeService = (app as any).realtimeService;
      const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const pubJwk = keys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
      const deviceId = 'dev-fault-dualws';
      const screenId = 'screen-fault-dualws';

      db.saveDevice({
        id: deviceId,
        public_key: pubJwk,
        token_hash: hashDeviceToken('tok-dualws'),
        platform: 'linux',
        mode: 'browser',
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
        created_at: Date.now()
      });
      db.saveScreen({
        id: screenId,
        name: 'Dual WS Fault Screen',
        group_id: null,
        group_key: 'general',
        device_id: deviceId,
        playlist_id: null,
        orientation: 'landscape',
        timezone: 'Asia/Jakarta',
        critical: false,
        status: 'offline',
        created_at: Date.now()
      });

      const wsA = await openWs(wsUrl);
      const welcomeA = waitForWsMessage(wsA, (m) => m.t === 'welcome');
      wsA.send(JSON.stringify(makeSignedHello(deviceId, keys.privateKey)));
      await welcomeA;

      const closeA = waitForWsClose(wsA);
      const wsB = await openWs(wsUrl);
      const welcomeB = waitForWsMessage(wsB, (m) => m.t === 'welcome');
      wsB.send(JSON.stringify(makeSignedHello(deviceId, keys.privateKey)));
      await welcomeB;

      const closedInfo = await closeA;
      expect(closedInfo.code).toBe(4000);
      expect(closedInfo.reason).toBe('replaced');

      await new Promise((r) => setTimeout(r, 40));

      const mcPromise = waitForWsMessage(wsB, (m) => m.t === 'manifest.changed');
      realtime.notifyManifestChanged(screenId, 'v-fault-dual');
      const mc = await mcPromise;
      expect(mc.p.version).toBe('v-fault-dual');

      const cmdPromise = waitForWsMessage(wsB, (m) => m.t === 'cmd.reload');
      expect(realtime.sendCommand(screenId, 'cmd.reload')).toBe(true);
      await cmdPromise;

      wsB.close();
      await waitForWsClose(wsB);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('4) [T-07] 50 concurrent WebSocket + signed REST clients all come online quickly with zero false offline and debounced writes', async () => {
    const CLIENT_COUNT = 50;
    const storageDir = createTempDir('signage-fault-50clients-');
    const app = buildApp(makeTestConfig(storageDir));
    const sockets: WebSocketType[] = [];

    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsUrl = address.replace(/^http/, 'ws') + '/ws/player';
      const db: Database = (app as any).db;

      const clients = Array.from({ length: CLIENT_COUNT }, (_, idx) => {
        const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const pubJwk = keys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
        const deviceId = `dev-fleet-${String(idx + 1).padStart(2, '0')}`;
        const screenId = `screen-fleet-${String(idx + 1).padStart(2, '0')}`;
        const token = `tok-fleet-${idx + 1}`;
        db.saveDevice({
          id: deviceId,
          public_key: pubJwk,
          token_hash: hashDeviceToken(token),
          platform: 'linux',
          mode: 'browser',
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
          created_at: Date.now()
        });
        db.saveScreen({
          id: screenId,
          name: `Fleet Screen ${idx + 1}`,
          group_id: null,
          group_key: 'general',
          device_id: deviceId,
          playlist_id: null,
          orientation: 'landscape',
          timezone: 'Asia/Jakarta',
          critical: false,
          status: 'offline',
          created_at: Date.now()
        });
        return { deviceId, screenId, token, privateKey: keys.privateKey };
      });
      db.flush();
      const flushesBefore = db.getFlushCount();

      const startedAt = Date.now();
      await Promise.all(
        clients.map(async (c) => {
          // 1. Open WebSocket & authenticate
          const ws = await openWs(wsUrl);
          sockets.push(ws);
          const welcomeP = waitForWsMessage(ws, (m) => m.t === 'welcome');
          ws.send(JSON.stringify(makeSignedHello(c.deviceId, c.privateKey)));
          await welcomeP;

          // 2. Send heartbeat & await ack
          const ackP = waitForWsMessage(ws, (m) => m.t === 'ack' && m.id === `hb-${c.deviceId}`);
          ws.send(
            JSON.stringify({
              v: 1,
              t: 'heartbeat',
              id: `hb-${c.deviceId}`,
              ts: Date.now(),
              p: { state: 'playing', manifest_version: 'v1' }
            })
          );
          await ackP;

          // 3. Concurrent signed REST manifest fetch
          const tsSec = Math.floor(Date.now() / 1000);
          const nonce = randomUUID();
          const path = '/api/v1/player/manifest';
          const sig = signP1363(
            c.privateKey,
            formatRestStringToSign('GET', path, tsSec, nonce, '')
          );
          const res = await fetch(`${address}${path}`, {
            headers: {
              authorization: `Device ${c.token}`,
              'x-device-id': c.deviceId,
              'x-ts': String(tsSec),
              'x-nonce': nonce,
              'x-sig': sig
            }
          });
          expect(res.status).toBe(200);
        })
      );
      const elapsedMs = Date.now() - startedAt;

      // All 50 screens MUST be online ('playing') well within 3 minutes (< 180s), zero false offline
      expect(elapsedMs).toBeLessThan(30_000);
      const fleetScreens = clients.map((c) => db.getScreenById(c.screenId)!);
      const onlineCount = fleetScreens.filter((s) => s.status === 'playing').length;
      const offlineCount = fleetScreens.filter((s) => s.status === 'offline').length;
      expect(onlineCount).toBe(CLIENT_COUNT);
      expect(offlineCount).toBe(0);

      // Debounced persistence kept flushes bounded despite 50+ concurrent updates
      const flushesDuring = db.getFlushCount() - flushesBefore;
      expect(flushesDuring).toBeLessThanOrEqual(10);
    } finally {
      for (const ws of sockets) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      await app.close();
    }
  }, 30_000);

  it('5) [Network Cut] handles abrupt TCP WebSocket drop + reconnect pending command delivery, and mid-upload HTTP abort cleanly', async () => {
    const storageDir = createTempDir('signage-fault-netcut-');
    const app = buildApp(makeTestConfig(storageDir));

    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsUrl = address.replace(/^http/, 'ws') + '/ws/player';
      const parsedUrl = new URL(address);
      const db: Database = (app as any).db;
      const realtime: RealtimeService = (app as any).realtimeService;

      const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const pubJwk = keys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
      const deviceId = 'dev-fault-netcut';
      const screenId = 'screen-fault-netcut';

      db.saveDevice({
        id: deviceId,
        public_key: pubJwk,
        token_hash: hashDeviceToken('tok-netcut'),
        platform: 'linux',
        mode: 'browser',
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
        created_at: Date.now()
      });
      db.saveScreen({
        id: screenId,
        name: 'NetCut Screen',
        group_id: null,
        group_key: 'general',
        device_id: deviceId,
        playlist_id: null,
        orientation: 'landscape',
        timezone: 'Asia/Jakarta',
        critical: false,
        status: 'offline',
        created_at: Date.now()
      });

      // (a) Abrupt TCP drop on WebSocket (no close frame)
      const ws1 = await openWs(wsUrl);
      const w1 = waitForWsMessage(ws1, (m) => m.t === 'welcome');
      ws1.send(JSON.stringify(makeSignedHello(deviceId, keys.privateKey)));
      await w1;

      const rawTcpSocket = (ws1 as any)._socket as net.Socket;
      rawTcpSocket.destroy();
      await new Promise((r) => setTimeout(r, 80));

      // Send command while disconnected -> queued as pending command
      const sentNow = realtime.sendCommand(screenId, 'cmd.check');
      expect(sentNow).toBe(false);
      expect(db.getPendingCommandsForDevice(deviceId).length).toBeGreaterThanOrEqual(1);

      // Reconnect with new socket -> queued command is delivered immediately after welcome
      const ws2 = await openWs(wsUrl);
      const pendingDelivered = waitForWsMessage(ws2, (m) => m.t === 'cmd.check');
      ws2.send(JSON.stringify(makeSignedHello(deviceId, keys.privateKey)));
      await pendingDelivered;
      expect(db.getPendingCommandsForDevice(deviceId)).toHaveLength(0);
      ws2.close();
      await waitForWsClose(ws2);

      // (b) Abrupt network drop mid-stream during real HTTP multipart upload
      const loginRes = await fetch(`${address}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'FaultAdminPassword123!' })
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      const sessionCookie = setCookie.split(';')[0];
      const csrfToken = ((await loginRes.json()) as any).csrf_token;

      const boundary = '----FaultNetCutBoundary';
      const mp4Header = Buffer.from([
        0x00, 0x00, 0x00, 0x18,
        0x66, 0x74, 0x79, 0x70,
        0x69, 0x73, 0x6f, 0x6d,
        0x00, 0x00, 0x02, 0x00
      ]);
      const partialBody = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="file"; filename="cut-mid-upload.mp4"\r\n` +
            `Content-Type: video/mp4\r\n\r\n`
        ),
        mp4Header,
        Buffer.alloc(128 * 1024, 0x33)
        // Intentionally omit closing boundary and abort TCP socket!
      ]);

      await new Promise<void>((resolve) => {
        const req = http.request({
          hostname: parsedUrl.hostname,
          port: Number(parsedUrl.port),
          path: '/api/v1/media/upload',
          method: 'POST',
          headers: {
            cookie: sessionCookie,
            'x-csrf-token': csrfToken,
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'content-length': String(partialBody.length + 512 * 1024)
          }
        });
        req.on('error', () => resolve());
        req.write(partialBody, () => {
          setTimeout(() => {
            req.destroy();
            resolve();
          }, 50);
        });
      });

      await new Promise((r) => setTimeout(r, 150));

      // Server remains healthy and zero partial hash-named files or .part files remain
      const healthAfter = await fetch(`${address}/healthz`);
      expect(healthAfter.status).toBe(200);
      const mediaFiles = readdirSync(join(storageDir, 'media')).filter((f) => !f.startsWith('.'));
      const partFiles = readdirSync(join(storageDir, 'media', '.parts'));
      expect(mediaFiles).toHaveLength(0);
      expect(partFiles).toHaveLength(0);
    } finally {
      await app.close();
    }
  }, 20_000);
});
