import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  authErrorBodySchema,
  CLOCK_SKEW_TOLERANCE_SECONDS,
  formatRestStringToSign,
  HEARTBEAT_INTERVAL_SECONDS,
  signP1363,
  type AuthErrorCode,
  type WsEnvelope
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config/index.js';
import type { Database } from '../src/db/database.js';
import { hashDeviceToken } from '../src/security/secrets.js';
import type { RealtimeService } from '../src/realtime/service.js';

class FakeSocket extends EventEmitter {
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = 1;
  sentMessages: WsEnvelope[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  send(data: string) {
    this.sentMessages.push(JSON.parse(data));
  }

  ping() {}

  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    this.readyState = this.CLOSED;
    this.emit('close', code ?? 1000, Buffer.from(reason ?? ''));
  }

  terminate() {
    this.readyState = this.CLOSED;
    this.emit('close', 1006, Buffer.alloc(0));
  }

  receiveMessage(envelope: WsEnvelope) {
    this.emit('message', Buffer.from(JSON.stringify(envelope)));
  }
}

function makeSignedHeaders(params: {
  method: string;
  path: string;
  deviceId: string;
  token: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  tsSec?: number;
  nonce?: string;
  body?: unknown;
  sigOverride?: string;
}) {
  const tsSec = params.tsSec ?? Math.floor(Date.now() / 1000);
  const nonce = params.nonce ?? randomUUID();
  const bodyStr = params.body ? JSON.stringify(params.body) : '';
  const stringToSign = formatRestStringToSign(params.method, params.path, tsSec, nonce, bodyStr);
  const sig = params.sigOverride ?? signP1363(params.privateKey, stringToSign);
  return {
    authorization: `Device ${params.token}`,
    'x-device-id': params.deviceId,
    'x-ts': String(tsSec),
    'x-nonce': nonce,
    'x-sig': sig
  };
}

function makeSignedHello(
  deviceId: string,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  opts: { ts?: number; nonce?: string; sig?: string } = {}
): WsEnvelope {
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? randomUUID();
  const sig = opts.sig ?? signP1363(privateKey, `${deviceId}\n${ts}\n${nonce}`);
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

describe('S0-5 — Machine-Readable Auth Error Codes (§3) & WebSocket hello Validation (§4)', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let db: Database;
  let realtimeService: RealtimeService;

  const deviceKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const devicePubJwk = deviceKeys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
  const deviceId = 'dev-s05-01';
  const deviceToken = 'tok-s05-secret-valid-token';
  const screenId = 'screen-s05-01';

  const assertAuthErrorContract = (
    res: { statusCode: number; headers: Record<string, any>; json: () => any },
    expectedStatus: number,
    expectedCode: AuthErrorCode
  ) => {
    expect(res.statusCode).toBe(expectedStatus);
    expect(res.headers['x-server-time']).toBeDefined();
    const body = res.json();
    const parsed = authErrorBodySchema.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(body.code).toBe(expectedCode);
    // Legacy client compatibility: human-readable `error` string must remain present
    expect(typeof body.error).toBe('string');
    expect(body.error.length).toBeGreaterThan(0);
    expect(typeof body.server_time).toBe('number');
    expect(Math.abs(Date.now() - body.server_time)).toBeLessThan(10_000);
  };

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'signage-s0-5-'));
    const config: Config = {
      PORT: 0,
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      STORAGE_DIR: tmpDir,
      COOKIE_SECRET: 'test-cookie-secret-s0-5-very-long-32-chars',
      ADMIN_INITIAL_USERNAME: 'admin',
      ADMIN_INITIAL_PASSWORD: 'TestAdminPassword123!',
      ROOT_CA_FINGERPRINT: '0'.repeat(64),
      TRUST_PROXY: 'false',
      CORS_ALLOWED_ORIGINS: '',
      CLAMAV_REQUIRED: false
    };
    app = buildApp(config);
    await app.ready();
    db = (app as any).db;
    realtimeService = (app as any).realtimeService;

    db.saveDevice({
      id: deviceId,
      public_key: devicePubJwk,
      token_hash: hashDeviceToken(deviceToken),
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
      name: 'Screen S0-5',
      group_id: null,
      group_key: 'general',
      device_id: deviceId,
      playlist_id: null,
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      status: 'offline',
      policy: {
        domain_allowlist: ['*'],
        heartbeat_s: 15,
        download_parallel: 2,
        download_window: null,
        volume: 50,
        free_space_min: '10%'
      },
      created_at: Date.now()
    });
  });

  afterEach(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('REST Device Auth Contract Codes (§3)', () => {
    it('1) returns 401 bad_request_auth when required headers are missing or X-Ts is malformed', async () => {
      const resMissing = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check'
      });
      assertAuthErrorContract(resMissing, 401, 'bad_request_auth');

      const resBadTs = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: {
          authorization: `Device ${deviceToken}`,
          'x-device-id': deviceId,
          'x-ts': 'not-a-timestamp',
          'x-nonce': randomUUID(),
          'x-sig': 'invalid'
        }
      });
      assertAuthErrorContract(resBadTs, 401, 'bad_request_auth');
    });

    it('2) returns 401 clock_skew when X-Ts is outside ±5 minutes tolerance', async () => {
      const skewPast = Math.floor(Date.now() / 1000) - (CLOCK_SKEW_TOLERANCE_SECONDS + 30);
      const resPast = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/check',
          deviceId,
          token: deviceToken,
          privateKey: deviceKeys.privateKey,
          tsSec: skewPast
        })
      });
      assertAuthErrorContract(resPast, 401, 'clock_skew');

      const skewFuture = Math.floor(Date.now() / 1000) + (CLOCK_SKEW_TOLERANCE_SECONDS + 30);
      const resFuture = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/check',
          deviceId,
          token: deviceToken,
          privateKey: deviceKeys.privateKey,
          tsSec: skewFuture
        })
      });
      assertAuthErrorContract(resFuture, 401, 'clock_skew');
    });

    it('3) returns 401 device_not_found when device_id is unknown', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/check',
          deviceId: 'dev-does-not-exist',
          token: deviceToken,
          privateKey: deviceKeys.privateKey
        })
      });
      assertAuthErrorContract(res, 401, 'device_not_found');
    });

    it('4) returns 401 device_revoked when device has revoked_at set', async () => {
      const device = db.getDeviceById(deviceId)!;
      device.revoked_at = Date.now();
      db.saveDevice(device);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/check',
          deviceId,
          token: deviceToken,
          privateKey: deviceKeys.privateKey
        })
      });
      assertAuthErrorContract(res, 401, 'device_revoked');
    });

    it('5) returns 401 invalid_token when bearer Device token does not match hash', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/check',
          deviceId,
          token: 'wrong-token-value',
          privateKey: deviceKeys.privateKey
        })
      });
      assertAuthErrorContract(res, 401, 'invalid_token');
    });

    it('6) returns 401 bad_signature when ECDSA signature is invalid', async () => {
      const otherKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/check',
          deviceId,
          token: deviceToken,
          privateKey: otherKeys.privateKey
        })
      });
      assertAuthErrorContract(res, 401, 'bad_signature');
    });

    it('7) returns 409 nonce_reused when an already-used X-Nonce is replayed', async () => {
      const fixedNonce = `nonce-replay-${randomUUID()}`;
      const headers = makeSignedHeaders({
        method: 'GET',
        path: '/api/v1/player/check',
        deviceId,
        token: deviceToken,
        privateKey: deviceKeys.privateKey,
        nonce: fixedNonce
      });

      const firstRes = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers
      });
      expect(firstRes.statusCode).toBe(200);

      const replayRes = await app.inject({
        method: 'GET',
        url: '/api/v1/player/check',
        headers
      });
      assertAuthErrorContract(replayRes, 409, 'nonce_reused');
    });

    it('8) returns 404 device_not_paired on GET /api/v1/player/manifest when device has no bound screen', async () => {
      // Unbind screen from device
      const screen = db.getScreenById(screenId)!;
      screen.device_id = null;
      db.saveScreen(screen);

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/player/manifest',
        headers: makeSignedHeaders({
          method: 'GET',
          path: '/api/v1/player/manifest',
          deviceId,
          token: deviceToken,
          privateKey: deviceKeys.privateKey
        })
      });
      assertAuthErrorContract(res, 404, 'device_not_paired');
    });
  });

  describe('WebSocket hello Validation & welcome.heartbeat_s (§4)', () => {
    it('rejects hello with ts outside ±5m tolerance (both seconds and legacy ms units)', async () => {
      const wsPastSec = new FakeSocket();
      realtimeService.handleConnection(wsPastSec as any);
      wsPastSec.receiveMessage(
        makeSignedHello(deviceId, deviceKeys.privateKey, {
          ts: Math.floor(Date.now() / 1000) - (CLOCK_SKEW_TOLERANCE_SECONDS + 10)
        })
      );
      await Promise.resolve();
      expect(wsPastSec.sentMessages.some((m) => m.t === 'welcome')).toBe(false);
      expect(wsPastSec.closeCalls.length).toBeGreaterThanOrEqual(1);
      expect(wsPastSec.closeCalls[0].code).toBe(1008);

      const wsFutureSec = new FakeSocket();
      realtimeService.handleConnection(wsFutureSec as any);
      wsFutureSec.receiveMessage(
        makeSignedHello(deviceId, deviceKeys.privateKey, {
          ts: Math.floor(Date.now() / 1000) + (CLOCK_SKEW_TOLERANCE_SECONDS + 10)
        })
      );
      await Promise.resolve();
      expect(wsFutureSec.sentMessages.some((m) => m.t === 'welcome')).toBe(false);
      expect(wsFutureSec.closeCalls[0].code).toBe(1008);

      const wsPastMs = new FakeSocket();
      realtimeService.handleConnection(wsPastMs as any);
      wsPastMs.receiveMessage(
        makeSignedHello(deviceId, deviceKeys.privateKey, {
          ts: Date.now() - (CLOCK_SKEW_TOLERANCE_SECONDS + 10) * 1000
        })
      );
      await Promise.resolve();
      expect(wsPastMs.sentMessages.some((m) => m.t === 'welcome')).toBe(false);
      expect(wsPastMs.closeCalls[0].code).toBe(1008);
    });

    it('rejects replayed hello (same nonce used twice)', async () => {
      const replayedHello = makeSignedHello(deviceId, deviceKeys.privateKey, {
        nonce: `ws-replay-${randomUUID()}`
      });

      const ws1 = new FakeSocket();
      realtimeService.handleConnection(ws1 as any);
      ws1.receiveMessage(replayedHello);
      await Promise.resolve();
      expect(ws1.sentMessages.some((m) => m.t === 'welcome')).toBe(true);

      // Replay the exact same signed hello message on a second socket
      const ws2 = new FakeSocket();
      realtimeService.handleConnection(ws2 as any);
      ws2.receiveMessage(replayedHello);
      await Promise.resolve();
      expect(ws2.sentMessages.some((m) => m.t === 'welcome')).toBe(false);
      expect(ws2.closeCalls.length).toBeGreaterThanOrEqual(1);
      expect(ws2.closeCalls[0].code).toBe(1008);
    });

    it('accepts legacy ms hello.ts within ±5m and returns welcome.heartbeat_s from screen.policy.heartbeat_s', async () => {
      // Screen has policy.heartbeat_s = 15
      const wsCustom = new FakeSocket();
      realtimeService.handleConnection(wsCustom as any);
      wsCustom.receiveMessage(
        makeSignedHello(deviceId, deviceKeys.privateKey, {
          ts: Date.now() // legacy ms timestamp within ±5m
        })
      );
      await Promise.resolve();

      const welcomeCustom = wsCustom.sentMessages.find((m) => m.t === 'welcome');
      expect(welcomeCustom).toBeDefined();
      expect(welcomeCustom!.p.heartbeat_s).toBe(15);

      // Remove custom policy -> falls back to HEARTBEAT_INTERVAL_SECONDS (30)
      const screen = db.getScreenById(screenId)!;
      screen.policy = null;
      db.saveScreen(screen);

      const wsDefault = new FakeSocket();
      realtimeService.handleConnection(wsDefault as any);
      wsDefault.receiveMessage(
        makeSignedHello(deviceId, deviceKeys.privateKey, {
          ts: Math.floor(Date.now() / 1000) // canonical seconds timestamp
        })
      );
      await Promise.resolve();

      const welcomeDefault = wsDefault.sentMessages.find((m) => m.t === 'welcome');
      expect(welcomeDefault).toBeDefined();
      expect(welcomeDefault!.p.heartbeat_s).toBe(HEARTBEAT_INTERVAL_SECONDS);
    });
  });
});
