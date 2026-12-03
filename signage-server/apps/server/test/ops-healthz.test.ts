import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  formatRestStringToSign,
  healthzResponseSchema,
  signP1363
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config/index.js';
import type { Database } from '../src/db/database.js';
import { hashDeviceToken } from '../src/security/secrets.js';

describe('S0-7 — /healthz (DB Health 503 + X-Server-Time Bootstrap) & /metrics Protection', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let db: Database;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'signage-s0-7-'));
    const config: Config = {
      PORT: 0,
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      STORAGE_DIR: tmpDir,
      COOKIE_SECRET: 'test-cookie-secret-s0-7-very-long-32-chars',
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
  });

  afterEach(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves GET /healthz without auth, includes X-Server-Time header, matches healthzResponseSchema, and leaks no screen data', async () => {
    db.saveScreen({
      id: 'screen-secret-lobby',
      name: 'Confidential Boardroom TV',
      group_id: null,
      group_key: 'exec',
      playlist_id: null,
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: true,
      status: 'playing',
      created_at: Date.now()
    });

    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);

    const serverTimeHeader = Number(res.headers['x-server-time']);
    expect(Number.isFinite(serverTimeHeader)).toBe(true);
    expect(Math.abs(Date.now() - serverTimeHeader)).toBeLessThan(10_000);

    const body = res.json();
    expect(healthzResponseSchema.safeParse(body).success).toBe(true);
    expect(body.status).toBe('pass');
    expect(body.database).toBe('connected');
    expect(body.timestamp).toBe(serverTimeHeader);

    // Must not expose any screen data or names
    const rawBody = res.body;
    expect(rawBody).not.toContain('Confidential Boardroom TV');
    expect(rawBody).not.toContain('screen-secret-lobby');
    expect(rawBody).not.toContain('screens');
  });

  it('returns 503 with status=fail and database=down when repository is shut down or unhealthy', async () => {
    // 1. Shutting down repository via db.close()
    db.close();

    const resClosed = await app.inject({ method: 'GET', url: '/healthz' });
    expect(resClosed.statusCode).toBe(503);
    expect(Number.isFinite(Number(resClosed.headers['x-server-time']))).toBe(true);

    const bodyClosed = resClosed.json();
    expect(healthzResponseSchema.safeParse(bodyClosed).success).toBe(true);
    expect(bodyClosed.status).toBe('fail');
    expect(bodyClosed.database).toBe('down');
    expect(typeof bodyClosed.timestamp).toBe('number');
  });

  it('returns 503 when repository throws during health probe', async () => {
    const origListScreens = db.listScreens.bind(db);
    (db as any).listScreens = () => {
      throw new Error('Simulated DB I/O failure');
    };
    try {
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(503);
      expect(Number.isFinite(Number(res.headers['x-server-time']))).toBe(true);
      const body = res.json();
      expect(healthzResponseSchema.safeParse(body).success).toBe(true);
      expect(body.status).toBe('fail');
      expect(body.database).toBe('down');
    } finally {
      (db as any).listScreens = origListScreens;
    }
  });

  it('allows a simulated node with +1h skewed clock to bootstrap clock offset from /healthz and pass signed REST auth', async () => {
    const deviceKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const devicePubJwk = deviceKeys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
    const deviceId = 'dev-clock-sim-01';
    const deviceToken = 'tok-clock-sim-secret';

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

    // Simulate node local clock skewed +1 hour ahead of server
    const simulatedSkewMs = 3600 * 1000;
    const nodeLocalClockNow = () => Date.now() + simulatedSkewMs;

    // Without bootstrap, signed request fails with 401 clock_skew
    const skewedTsSec = Math.floor(nodeLocalClockNow() / 1000);
    const nonce1 = randomUUID();
    const path = '/api/v1/player/check';
    const skewedSig = signP1363(
      deviceKeys.privateKey,
      formatRestStringToSign('GET', path, skewedTsSec, nonce1, '')
    );
    const failedRes = await app.inject({
      method: 'GET',
      url: path,
      headers: {
        authorization: `Device ${deviceToken}`,
        'x-device-id': deviceId,
        'x-ts': String(skewedTsSec),
        'x-nonce': nonce1,
        'x-sig': skewedSig
      }
    });
    expect(failedRes.statusCode).toBe(401);
    expect(failedRes.json().code).toBe('clock_skew');

    // Node bootstraps clock offset from unauthenticated GET /healthz
    const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRes.statusCode).toBe(200);
    const serverTimeMs = Number(healthRes.headers['x-server-time']) || healthRes.json().timestamp;
    const clockOffsetMs = serverTimeMs - nodeLocalClockNow();
    expect(Math.abs(clockOffsetMs + simulatedSkewMs)).toBeLessThan(2000);

    // Retry signed request using corrected clock -> 200 OK
    const correctedTsSec = Math.floor((nodeLocalClockNow() + clockOffsetMs) / 1000);
    const nonce2 = randomUUID();
    const correctedSig = signP1363(
      deviceKeys.privateKey,
      formatRestStringToSign('GET', path, correctedTsSec, nonce2, '')
    );
    const okRes = await app.inject({
      method: 'GET',
      url: path,
      headers: {
        authorization: `Device ${deviceToken}`,
        'x-device-id': deviceId,
        'x-ts': String(correctedTsSec),
        'x-nonce': nonce2,
        'x-sig': correctedSig
      }
    });
    expect(okRes.statusCode).toBe(200);
  });

  it('restricts /metrics to Admin session and keeps /metrics out of public Caddyfile proxy', async () => {
    // 1. Unauthenticated -> 401
    const anonRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(anonRes.statusCode).toBe(401);

    // 2. Admin login -> 200
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'TestAdminPassword123!' }
    });
    expect(adminLogin.statusCode).toBe(200);
    const adminCookie = `__Host-session=${adminLogin.cookies.find((c: any) => c.name === '__Host-session')!.value}`;

    const adminRes = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { cookie: adminCookie }
    });
    expect(adminRes.statusCode).toBe(200);
    expect(typeof adminRes.json().uptime_seconds).toBe('number');

    // 3. Caddyfile must not publicly proxy /metrics
    const caddyPath = fileURLToPath(new URL('../../../deploy/Caddyfile', import.meta.url));
    const caddyContent = readFileSync(caddyPath, 'utf8');
    expect(caddyContent).not.toMatch(/@api\s+path[^\n]*\/metrics/);
    expect(caddyContent).toMatch(/@api\s+path[^\n]*\/healthz/);
  });
});
