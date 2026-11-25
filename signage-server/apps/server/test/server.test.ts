import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  formatRestStringToSign,
  signP1363,
  verifyManifestObject,
  type Capabilities
} from '@signage/protocol';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';

describe('Signage Server End-to-End Suite', () => {
  let app: FastifyInstance;

  // Generate test device keys
  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  const sampleCapabilities: Capabilities = {
    codecs: ['h264', 'hevc'],
    max_resolution: [3840, 2160],
    audio_out: 'hdmi',
    hls: true,
    webrtc: false,
    service_worker: false,
    wake_lock: false,
    mediacaps: { h264_2160: 'smooth' }
  };

  let registeredDeviceId: string;
  let pairingCode: string;
  let pollToken: string;
  let deviceToken: string;
  let serverPublicKeyPem: string;

  beforeAll(async () => {
    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: '/tmp/signage-test-storage',
      COOKIE_SECRET: 'test-secret-at-least-32-chars-long-abc'
    });
    app = buildApp(config);
    await app.ready();
    serverPublicKeyPem = (app as any).keyService.getPublicKeyPem();
  });

  afterAll(async () => {
    (app as any).realtimeService.close();
    await app.close();
  });

  describe('Ops & Monitoring', () => {
    it('GET /healthz returns 200 with pass status', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/healthz'
      });
      expect(res.statusCode).toBe(200);
      const json = res.json();
      expect(json.status).toBe('pass');
      expect(json.database).toBe('connected');
    });

    it('GET /metrics returns memory and screen statistics', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/metrics'
      });
      expect(res.statusCode).toBe(200);
      const json = res.json();
      expect(json.screens_total).toBeGreaterThanOrEqual(1);
    });

    it('GET /updates/linux-x86_64/latest returns Tauri updater payload', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/updates/linux-x86_64/latest'
      });
      expect(res.statusCode).toBe(200);
      const json = res.json();
      expect(json.version).toBe('1.0.0');
      expect(json.signature).toBeDefined();
    });
  });

  describe('Admin Auth & CMS Screen Operations', () => {
    let sessionCookie: string;

    it('logs in admin with initial credentials', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          username: 'admin',
          password: 'Admin123456!'
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.cookies.find((c) => c.name === 'session_id')).toBeDefined();
      sessionCookie = res.cookies.find((c) => c.name === 'session_id')!.value;
    });

    it('rejects invalid password', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          username: 'admin',
          password: 'WrongPassword'
        }
      });
      expect(res.statusCode).toBe(401);
    });

    it('creates a new screen in CMS', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/screens',
        payload: {
          id: 'test-screen-lobby',
          name: 'Lobby Screen Unit Test',
          orientation: 'landscape',
          timezone: 'Asia/Jakarta'
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().id).toBe('test-screen-lobby');
    });
  });

  describe('Node Protocol: Register & Pairing Flow', () => {
    it('registers player node via POST /api/v1/player/register', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/player/register',
        payload: {
          node_name: 'Unit-Test-Node-01',
          pin_verifier: {
            alg: 'pbkdf2-sha256',
            iter: 600000,
            salt: 'salt123',
            hash: 'hash123'
          },
          public_key: deviceJwk,
          platform: 'linux-x86_64',
          mode: 'desktop',
          version: '1.0.0',
          capabilities: sampleCapabilities
        }
      });

      expect(res.statusCode).toBe(201);
      const json = res.json();
      expect(json.device_id).toBeDefined();
      expect(json.pairing_code).toHaveLength(6);
      expect(json.poll_token).toBeDefined();

      registeredDeviceId = json.device_id;
      pairingCode = json.pairing_code;
      pollToken = json.poll_token;
    });

    it('admin pairs screen using the pairing code', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/screens/test-screen-lobby/pair',
        payload: {
          code: pairingCode
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    });

    it('node retrieves device_token via GET /api/v1/player/pairing/:device_id', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/player/pairing/${registeredDeviceId}`,
        headers: {
          Authorization: `Poll ${pollToken}`
        }
      });
      expect(res.statusCode).toBe(200);
      const json = res.json();
      expect(json.status).toBe('paired');
      expect(json.device_token).toBeDefined();
      expect(json.server_signing_keys).toHaveLength(1);

      deviceToken = json.device_token;
    });
  });

  describe('Signed REST Node Requests (/api/v1/player/*)', () => {
    function createSignedHeaders(method: string, path: string, body = '') {
      const ts = Math.floor(Date.now() / 1000);
      const nonce = `nonce-${Date.now()}-${Math.random()}`;
      const stringToSign = formatRestStringToSign(method, path, ts, nonce, body);
      const sig = signP1363(deviceKeys.privateKey, stringToSign);

      return {
        Authorization: `Device ${deviceToken}`,
        'X-Device-Id': registeredDeviceId,
        'X-Ts': ts.toString(),
        'X-Nonce': nonce,
        'X-Sig': sig,
        'Content-Type': 'application/json'
      };
    }

    it('fetches signed manifest successfully', async () => {
      const path = '/api/v1/player/manifest';
      const headers = createSignedHeaders('GET', path);

      const res = await app.inject({
        method: 'GET',
        url: path,
        headers
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['x-server-time']).toBeDefined();
      expect(res.headers['etag']).toBeDefined();

      const manifest = res.json();
      expect(manifest.version).toBeDefined();
      expect(manifest.screen.name).toBe('Lobby Screen Unit Test');

      // Verify that manifest is cryptographically signed by the server
      const isValid = verifyManifestObject(serverPublicKeyPem, manifest);
      expect(isValid).toBe(true);
    });

    it('supports 304 Not Modified when ETag matches', async () => {
      const path = '/api/v1/player/manifest';
      const initialHeaders = createSignedHeaders('GET', path);
      const initialRes = await app.inject({ method: 'GET', url: path, headers: initialHeaders });
      const etag = initialRes.headers['etag'] as string;

      const cachedHeaders = {
        ...createSignedHeaders('GET', path),
        'if-none-match': etag
      };

      const res = await app.inject({
        method: 'GET',
        url: path,
        headers: cachedHeaders
      });

      expect(res.statusCode).toBe(304);
    });

    it('rejects requests with timestamp outside clock skew tolerance (±5 min)', async () => {
      const path = '/api/v1/player/manifest';
      const expiredTs = Math.floor(Date.now() / 1000) - 400; // 400s > 300s tolerance
      const nonce = 'skewed-nonce-123';
      const stringToSign = formatRestStringToSign('GET', path, expiredTs, nonce, '');
      const sig = signP1363(deviceKeys.privateKey, stringToSign);

      const res = await app.inject({
        method: 'GET',
        url: path,
        headers: {
          Authorization: `Device ${deviceToken}`,
          'X-Device-Id': registeredDeviceId,
          'X-Ts': expiredTs.toString(),
          'X-Nonce': nonce,
          'X-Sig': sig
        }
      });

      expect(res.statusCode).toBe(401);
      expect(res.json().error).toContain('clock skew');
    });

    it('rejects replayed nonce with 409 Conflict', async () => {
      const path = '/api/v1/player/manifest';
      const headers = createSignedHeaders('GET', path);

      // First request succeeds
      const res1 = await app.inject({ method: 'GET', url: path, headers });
      expect(res1.statusCode).toBe(200);

      // Replaying the exact same nonce and signature returns 409
      const res2 = await app.inject({ method: 'GET', url: path, headers });
      expect(res2.statusCode).toBe(409);
    });

    it('rejects tampered signature with 401 Unauthorized', async () => {
      const path = '/api/v1/player/manifest';
      const headers = createSignedHeaders('GET', path);
      // Tamper signature by changing first character
      headers['X-Sig'] = (headers['X-Sig'][0] === 'A' ? 'B' : 'A') + headers['X-Sig'].slice(1);

      const res = await app.inject({ method: 'GET', url: path, headers });
      expect(res.statusCode).toBe(401);
    });

    it('submits status and event via POST with signature', async () => {
      const statusPayload = JSON.stringify({ state: 'playing', free_bytes: 4000000000 });
      const statusHeaders = createSignedHeaders('POST', '/api/v1/player/status', statusPayload);

      const statusRes = await app.inject({
        method: 'POST',
        url: '/api/v1/player/status',
        headers: statusHeaders,
        payload: statusPayload
      });
      expect(statusRes.statusCode).toBe(200);

      const eventPayload = JSON.stringify({ kind: 'net_change', detail: { online: true } });
      const eventHeaders = createSignedHeaders('POST', '/api/v1/player/events', eventPayload);

      const eventRes = await app.inject({
        method: 'POST',
        url: '/api/v1/player/events',
        headers: eventHeaders,
        payload: eventPayload
      });
      expect(eventRes.statusCode).toBe(200);
    });
  });

  describe('Asset Delivery with Range requests', () => {
    let sampleMediaId: string;

    beforeAll(() => {
      // Save test media file
      const mediaService = (app as any).mediaService;
      const fakeVideoBuffer = Buffer.alloc(1000, 0xaa);
      const media = mediaService.saveUploadedBuffer('test-video.mp4', fakeVideoBuffer, 'video/mp4');
      sampleMediaId = media.id;
    });

    it('serves full asset without Range header', async () => {
      const path = `/api/v1/player/assets/${sampleMediaId}`;
      const ts = Math.floor(Date.now() / 1000);
      const nonce = `asset-nonce-${Date.now()}`;
      const sig = signP1363(deviceKeys.privateKey, formatRestStringToSign('GET', path, ts, nonce, ''));

      const res = await app.inject({
        method: 'GET',
        url: path,
        headers: {
          Authorization: `Device ${deviceToken}`,
          'X-Device-Id': registeredDeviceId,
          'X-Ts': ts.toString(),
          'X-Nonce': nonce,
          'X-Sig': sig
        }
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-length']).toBe('1000');
      expect(res.headers['content-type']).toBe('video/mp4');
    });

    it('supports byte Range requests (206 Partial Content)', async () => {
      const path = `/api/v1/player/assets/${sampleMediaId}`;
      const ts = Math.floor(Date.now() / 1000);
      const nonce = `range-nonce-${Date.now()}`;
      const sig = signP1363(deviceKeys.privateKey, formatRestStringToSign('GET', path, ts, nonce, ''));

      const res = await app.inject({
        method: 'GET',
        url: path,
        headers: {
          Authorization: `Device ${deviceToken}`,
          'X-Device-Id': registeredDeviceId,
          'X-Ts': ts.toString(),
          'X-Nonce': nonce,
          'X-Sig': sig,
          Range: 'bytes=0-199'
        }
      });

      expect(res.statusCode).toBe(206);
      expect(res.headers['content-range']).toBe('bytes 0-199/1000');
      expect(res.headers['content-length']).toBe('200');
    });
  });
});
