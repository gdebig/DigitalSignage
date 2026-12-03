import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  signP1363,
  WS_PING_INTERVAL_SECONDS,
  type WsEnvelope
} from '@signage/protocol';
import { Database } from '../src/db/database.js';
import { KeyService } from '../src/keys/service.js';
import { ManifestService } from '../src/manifest/service.js';
import { RealtimeService } from '../src/realtime/service.js';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config/index.js';

class FakeSocket extends EventEmitter {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = 1; // OPEN
  sentMessages: WsEnvelope[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  pingCount = 0;
  terminated = false;

  send(data: string) {
    if (this.readyState !== this.OPEN) {
      throw new Error('Socket is not open');
    }
    this.sentMessages.push(JSON.parse(data));
  }

  ping() {
    this.pingCount += 1;
  }

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    // Do NOT emit 'close' synchronously unless explicitly triggered or simulate async close
  }

  emitClose(code = 1000, reason = '') {
    this.readyState = this.CLOSED;
    this.emit('close', code, Buffer.from(reason));
  }

  terminate() {
    this.terminated = true;
    if (this.readyState === this.CLOSED) return;
    this.readyState = this.CLOSED;
    this.emit('close', 1006, Buffer.alloc(0));
  }

  receiveMessage(envelope: WsEnvelope) {
    this.emit('message', Buffer.from(JSON.stringify(envelope)));
  }

  receivePong() {
    this.emit('pong');
  }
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

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: WsEnvelope) => boolean,
  timeoutMs = 3000
): Promise<WsEnvelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMsg = (raw: WebSocket.RawData) => {
      try {
        const msg: WsEnvelope = JSON.parse(raw.toString());
        if (predicate(msg)) {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(msg);
        }
      } catch {
        // ignore non-JSON
      }
    };

    ws.on('message', onMsg);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 3000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1000, reason: '' });
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for WebSocket close after ${timeoutMs}ms`));
    }, timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

describe('S0-4 — RealtimeService WebSocket resilience', () => {
  let tmpDir: string;
  let db: Database;
  let keyService: KeyService;
  let manifestService: ManifestService;
  let realtimeService: RealtimeService;
  let deviceId: string;
  let screenId: string;
  let deviceKeys: ReturnType<typeof generateKeyPairSync>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'signage-s0-4-'));
    db = new Database(tmpDir);
    keyService = new KeyService();
    manifestService = new ManifestService(db, keyService);
    realtimeService = new RealtimeService(db, keyService, manifestService);

    deviceKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pubJwk = deviceKeys.publicKey.export({ format: 'jwk' }) as Record<string, any>;

    deviceId = 'dev-ws-01';
    screenId = 'screen-ws-01';

    db.saveDevice({
      id: deviceId,
      name: 'WS Test Node',
      token_hash: 'deadbeef',
      public_key: pubJwk,
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      platform: 'linux',
      mode: 'browser',
      version: '1.0.0',
      capabilities: {},
      created_at: Date.now()
    });

    db.saveScreen({
      id: screenId,
      name: 'Lobby WS',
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
  });

  afterEach(() => {
    vi.useRealTimers();
    realtimeService.close();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('closes old socket A with code 4000 (replaced) when socket B authenticates, and closing A does not evict B (T-22 unit)', async () => {
    const wsA = new FakeSocket();
    const wsB = new FakeSocket();

    realtimeService.handleConnection(wsA as any);
    wsA.receiveMessage(makeSignedHello(deviceId, deviceKeys.privateKey));
    await Promise.resolve();
    expect(wsA.sentMessages.some((m) => m.t === 'welcome')).toBe(true);

    // Node opens socket B BEFORE socket A is closed
    realtimeService.handleConnection(wsB as any);
    wsB.receiveMessage(makeSignedHello(deviceId, deviceKeys.privateKey));
    await Promise.resolve();
    expect(wsB.sentMessages.some((m) => m.t === 'welcome')).toBe(true);

    // Old socket A must have been closed with code 4000 ('replaced')
    expect(wsA.closeCalls.length).toBeGreaterThanOrEqual(1);
    expect(wsA.closeCalls[0].code).toBe(4000);
    expect(wsA.closeCalls[0].reason).toBe('replaced');

    // Now old socket A finishes closing AFTER socket B is registered
    wsA.emitClose(4000, 'replaced');

    // Pending command queued in DB must be delivered to B (not dropped because A closed)
    db.savePendingCommand({
      id: 'cmd-pending-1',
      screen_id: screenId,
      device_id: deviceId,
      payload: { v: 1, t: 'cmd.reload', id: 'cmd-pending-1', ts: Date.now(), p: { cmd: 'cmd.reload' } },
      created_at: Date.now()
    });

    // manifest.changed must arrive at B
    realtimeService.notifyManifestChanged(screenId, 'v-after-replace');
    expect(wsB.sentMessages.some((m) => m.t === 'manifest.changed' && m.p.version === 'v-after-replace')).toBe(true);

    // Heartbeat on B triggers delivery of pending commands on B
    wsB.receiveMessage({
      v: 1,
      t: 'heartbeat',
      id: 'hb-1',
      ts: Date.now(),
      p: { state: 'playing', manifest_version: 'v-after-replace' }
    });
    await Promise.resolve();

    expect(wsB.sentMessages.some((m) => m.t === 'cmd.reload' && m.id === 'cmd-pending-1')).toBe(true);
    expect(wsA.sentMessages.some((m) => m.t === 'cmd.reload')).toBe(false);
    expect(db.getPendingCommandsForDevice(deviceId)).toHaveLength(0);
  });

  it('does not deliver pending commands to a stale socket when a newer socket owns the device', async () => {
    const wsA = new FakeSocket();
    const wsB = new FakeSocket();

    realtimeService.handleConnection(wsA as any);
    wsA.receiveMessage(makeSignedHello(deviceId, deviceKeys.privateKey));
    await Promise.resolve();

    realtimeService.handleConnection(wsB as any);
    wsB.receiveMessage(makeSignedHello(deviceId, deviceKeys.privateKey));
    await Promise.resolve();

    // Queue a pending command
    db.savePendingCommand({
      id: 'cmd-pending-stale',
      screen_id: screenId,
      device_id: deviceId,
      payload: { v: 1, t: 'cmd.check', id: 'cmd-pending-stale', ts: Date.now(), p: { cmd: 'cmd.check' } },
      created_at: Date.now()
    });

    // Simulate stale socket A somehow still sending a heartbeat before close
    wsA.readyState = wsA.OPEN;
    wsA.receiveMessage({
      v: 1,
      t: 'heartbeat',
      id: 'hb-stale',
      ts: Date.now(),
      p: { state: 'playing', manifest_version: 'v1' }
    });
    await Promise.resolve();

    // Stale socket A must NOT receive the pending command, and the command must remain pending for B
    expect(wsA.sentMessages.some((m) => m.id === 'cmd-pending-stale')).toBe(false);
    expect(db.getPendingCommandsForDevice(deviceId)).toHaveLength(1);

    // Socket B sends heartbeat -> receives the pending command
    wsB.receiveMessage({
      v: 1,
      t: 'heartbeat',
      id: 'hb-active',
      ts: Date.now(),
      p: { state: 'playing', manifest_version: 'v1' }
    });
    await Promise.resolve();

    expect(wsB.sentMessages.some((m) => m.id === 'cmd-pending-stale')).toBe(true);
    expect(db.getPendingCommandsForDevice(deviceId)).toHaveLength(0);
  });

  it('tracks pong (lastPongAt) and terminates a silent socket within <= 2 * WS_PING_INTERVAL_SECONDS (50s)', async () => {
    vi.useFakeTimers();
    const pingMs = WS_PING_INTERVAL_SECONDS * 1000; // 25_000 ms
    const maxSilentMs = 2 * pingMs; // 50_000 ms

    const ws = new FakeSocket();
    realtimeService.handleConnection(ws as any);
    ws.receiveMessage(makeSignedHello(deviceId, deviceKeys.privateKey));
    await Promise.resolve();

    // After 1 interval (25s), ping is sent and socket is still alive
    vi.advanceTimersByTime(pingMs);
    expect(ws.pingCount).toBe(1);
    expect(ws.terminated).toBe(false);
    expect(ws.readyState).toBe(ws.OPEN);

    // Without any pong, at 2 intervals (50s total), socket MUST be terminated (<= 50s)
    vi.advanceTimersByTime(pingMs);
    expect(maxSilentMs).toBe(50_000);
    expect(ws.terminated || ws.readyState === ws.CLOSED).toBe(true);
  });

  it('keeps socket alive indefinitely while pong replies arrive, then terminates within <= 50s after pong stops', async () => {
    vi.useFakeTimers();
    const pingMs = WS_PING_INTERVAL_SECONDS * 1000;

    const ws2 = new FakeSocket();
    realtimeService.handleConnection(ws2 as any);
    ws2.receiveMessage(makeSignedHello(deviceId, deviceKeys.privateKey));
    await Promise.resolve();

    // Cycle 1: t=25s ping -> t=25.12s pong
    vi.advanceTimersByTime(pingMs);
    expect(ws2.pingCount).toBe(1);
    vi.advanceTimersByTime(120);
    ws2.receivePong();

    // Cycle 2: t=50s ping -> t=50.12s pong
    vi.advanceTimersByTime(pingMs - 120);
    expect(ws2.pingCount).toBe(2);
    expect(ws2.terminated).toBe(false);
    vi.advanceTimersByTime(120);
    ws2.receivePong();

    // Cycle 3: t=75s ping -> t=75.12s pong
    vi.advanceTimersByTime(pingMs - 120);
    expect(ws2.pingCount).toBe(3);
    expect(ws2.terminated).toBe(false);
    vi.advanceTimersByTime(120);
    ws2.receivePong();

    // Now client goes silent after pong at t=75.12s!
    // At t=100s: server sends ping #4 (24.88s since last pong) -> still alive
    vi.advanceTimersByTime(pingMs - 120);
    expect(ws2.pingCount).toBe(4);
    expect(ws2.terminated).toBe(false);

    // At t=125s (49.88s <= 50s since last pong): still no pong -> MUST terminate!
    vi.advanceTimersByTime(pingMs);
    expect(ws2.terminated || ws2.readyState === ws2.CLOSED).toBe(true);
  });

  it('end-to-end T-22 over real WebSocket server: opening socket B before A closes delivers manifest.changed and pending commands to B', async () => {
    const appDir = mkdtempSync(join(tmpdir(), 'signage-s0-4-e2e-'));
    const config: Config = {
      PORT: 0,
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      STORAGE_DIR: appDir,
      COOKIE_SECRET: 'test-cookie-secret-s0-4-very-long-32-chars',
      ADMIN_INITIAL_USERNAME: 'admin',
      ADMIN_INITIAL_PASSWORD: 'TestAdminPassword123!',
      ROOT_CA_FINGERPRINT: '0'.repeat(64),
      TRUST_PROXY: 'false',
      CORS_ALLOWED_ORIGINS: '',
      CLAMAV_REQUIRED: false
    };

    const app = buildApp(config);
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const wsUrl = address.replace(/^http/, 'ws') + '/ws/player';

      const appDb: Database = (app as any).db;
      const appRealtime: RealtimeService = (app as any).realtimeService;

      const e2eKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const e2ePubJwk = e2eKeys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
      const e2eDeviceId = 'dev-e2e-t22';
      const e2eScreenId = 'screen-e2e-t22';

      appDb.saveDevice({
        id: e2eDeviceId,
        name: 'E2E T-22 Node',
        token_hash: 'e2ehash',
        public_key: e2ePubJwk,
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        platform: 'linux',
        mode: 'browser',
        version: '1.0.0',
        capabilities: {},
        created_at: Date.now()
      });

      appDb.saveScreen({
        id: e2eScreenId,
        name: 'E2E Screen',
        group_id: null,
        group_key: 'general',
        device_id: e2eDeviceId,
        playlist_id: null,
        orientation: 'landscape',
        timezone: 'Asia/Jakarta',
        critical: false,
        status: 'offline',
        created_at: Date.now()
      });

      // 1. Open socket A and authenticate
      const wsA = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        wsA.once('open', () => resolve());
        wsA.once('error', reject);
      });
      const welcomeAPromise = waitForMessage(wsA, (m) => m.t === 'welcome');
      wsA.send(JSON.stringify(makeSignedHello(e2eDeviceId, e2eKeys.privateKey)));
      await welcomeAPromise;

      // 2. Open socket B BEFORE socket A is closed
      const wsAClosePromise = waitForClose(wsA);
      const wsB = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        wsB.once('open', () => resolve());
        wsB.once('error', reject);
      });
      const welcomeBPromise = waitForMessage(wsB, (m) => m.t === 'welcome');
      wsB.send(JSON.stringify(makeSignedHello(e2eDeviceId, e2eKeys.privateKey)));
      await welcomeBPromise;

      // 3. Socket A must be closed by server with code 4000 ('replaced')
      const closeInfoA = await wsAClosePromise;
      expect(closeInfoA.code).toBe(4000);
      expect(closeInfoA.reason).toBe('replaced');

      // Give server event loop a brief tick to ensure A's close handler ran completely
      await new Promise((r) => setTimeout(r, 50));

      // 4. manifest.changed MUST arrive on B
      const manifestChangedPromise = waitForMessage(wsB, (m) => m.t === 'manifest.changed');
      appRealtime.notifyManifestChanged(e2eScreenId, 'v-t22-live');
      const manifestMsg = await manifestChangedPromise;
      expect(manifestMsg.p.version).toBe('v-t22-live');

      // 5. Pending command MUST arrive on B (both direct sendCommand and queued pending command via heartbeat)
      const directCmdPromise = waitForMessage(wsB, (m) => m.t === 'cmd.reload');
      const deliveredDirectly = appRealtime.sendCommand(e2eScreenId, 'cmd.reload');
      expect(deliveredDirectly).toBe(true);
      await directCmdPromise;

      appDb.savePendingCommand({
        id: 'cmd-e2e-pending',
        screen_id: e2eScreenId,
        device_id: e2eDeviceId,
        payload: { v: 1, t: 'cmd.check', id: 'cmd-e2e-pending', ts: Date.now(), p: { cmd: 'cmd.check' } },
        created_at: Date.now()
      });
      const pendingCmdPromise = waitForMessage(wsB, (m) => m.id === 'cmd-e2e-pending');
      wsB.send(
        JSON.stringify({
          v: 1,
          t: 'heartbeat',
          id: 'hb-e2e-1',
          ts: Date.now(),
          p: { state: 'playing', manifest_version: 'v-t22-live' }
        })
      );
      await pendingCmdPromise;
      expect(appDb.getPendingCommandsForDevice(e2eDeviceId)).toHaveLength(0);

      wsB.close();
      await waitForClose(wsB);
    } finally {
      await app.close();
      rmSync(appDir, { recursive: true, force: true });
    }
  });
});
