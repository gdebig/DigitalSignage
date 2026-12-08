import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../signage-server/apps/server/src/config/index.js';
import {
  PlayerCore,
  LockManager,
  type NetAdapter,
  type KeyStoreAdapter,
  type StorageAdapter,
  type DeviceInfoAdapter
} from '../packages/player-core/src/index.js';
import {
  formatRestStringToSign,
  signP1363,
  hashSha256Hex,
  type Capabilities
} from '../packages/protocol/src/index.js';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';

describe('Cross-Repo Integration: Server <-> Node Protocol', () => {
  let serverApp: FastifyInstance;
  let serverUrl: string;

  // Node device keys
  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  // Node Mock Storage
  const localStorageMap = new Map<string, string>();
  const assetStorageMap = new Map<string, Uint8Array>();

  const storageAdapter: StorageAdapter = {
    getItem: async (k) => localStorageMap.get(k) || null,
    setItem: async (k, v) => {
      localStorageMap.set(k, v);
    },
    removeItem: async (k) => {
      localStorageMap.delete(k);
    },
    saveAsset: async (sha, data) => {
      assetStorageMap.set(sha, data);
      return `/local/assets/${sha}`;
    },
    getAssetUri: async (sha) => (assetStorageMap.has(sha) ? `/local/assets/${sha}` : null),
    hasAsset: async (sha) => assetStorageMap.has(sha),
    listAssets: async () => Array.from(assetStorageMap.keys()),
    deleteAsset: async (sha) => {
      assetStorageMap.delete(sha);
    }
  };

  const keyStoreAdapter: KeyStoreAdapter = {
    getPublicKeyJwk: async () => deviceJwk,
    signP1363: async (data) => signP1363(deviceKeys.privateKey, data)
  };

  const netAdapter: NetAdapter = {
    fetch: async (url, init) => {
      // Use Fastify inject for testing
      const parsed = new URL(url);
      const res = await serverApp.inject({
        method: (init?.method as any) || 'GET',
        url: parsed.pathname + parsed.search,
        headers: init?.headers as any,
        payload: init?.body as any
      });

      const headersMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) headersMap[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v.toString();
      }

      return {
        status: res.statusCode,
        headers: headersMap,
        json: async () => res.json(),
        text: async () => res.body,
        arrayBuffer: async () => {
          const rawBuf = res.rawPayload;
          return rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
        }
      };
    },
    createWebSocket: () => ({
      send: () => {},
      close: () => {}
    })
  };

  const deviceInfoAdapter: DeviceInfoAdapter = {
    getCapabilities: (): Capabilities => ({
      codecs: ['h264', 'hevc'],
      max_resolution: [3840, 2160],
      audio_out: 'hdmi',
      hls: true,
      webrtc: false,
      service_worker: false,
      wake_lock: true,
      mediacaps: { h264_2160: 'smooth' }
    }),
    getPlatform: () => 'linux-x86_64',
    getMode: () => 'desktop',
    getAppVersion: () => '1.0.0',
    getFreeBytes: async () => 20000000000,
    getCpuUsage: async () => 12.5,
    getMemoryUsage: async () => 35.0
  };

  beforeAll(async () => {
    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: '/tmp/signage-cross-repo-test',
      COOKIE_SECRET: 'test-secret-at-least-32-chars-long-xyz'
    });
    serverApp = buildApp(config);
    await serverApp.ready();
    serverUrl = 'http://localhost:3000';

    // Add a sample media item to server and assign an explicit playlist (S2-1: fallback_all_media=false default)
    const mediaService = (serverApp as any).mediaService;
    const testVideoBuffer = Buffer.from('TEST-CROSS-REPO-VIDEO-STREAM');
    const savedMedia = await mediaService.saveUploadedBuffer('promo-video.mp4', testVideoBuffer, 'video/mp4');
    const db = (serverApp as any).db;
    await db.savePlaylist({
      id: 'pl-cross-repo',
      name: 'Cross-Repo Playlist',
      items: [
        {
          id: 'pi-cross-1',
          media_id: savedMedia.id,
          duration: 15,
          priority: 10,
          valid_from: '2020-01-01T00:00:00Z',
          valid_to: '2099-12-31T23:59:59Z'
        }
      ],
      created_at: Date.now(),
      updated_at: Date.now()
    });
    const screen = await db.getScreenById('screen-lobby-01');
    if (screen) {
      screen.playlist_id = 'pl-cross-repo';
      await db.saveScreen(screen);
      await (serverApp as any).manifestService.invalidateManifest('screen-lobby-01');
    }
  });

  afterAll(async () => {
    (serverApp as any).realtimeService.close();
    await serverApp.close();
  });

  it('runs complete lifecycle: Register -> Pair -> Sync Manifest -> Download Asset -> Heartbeat', async () => {
    // 1. Node registers
    const pinVerifier = await LockManager.createVerifier('888888');
    const regRes = await netAdapter.fetch(`${serverUrl}/api/v1/player/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        node_name: 'Lobby-Display-Linux',
        pin_verifier: pinVerifier,
        public_key: deviceJwk,
        platform: 'linux-x86_64',
        mode: 'desktop',
        version: '1.0.0',
        capabilities: deviceInfoAdapter.getCapabilities()
      })
    });

    expect(regRes.status).toBe(201);
    const regData = await regRes.json();
    expect(regData.device_id).toBeDefined();
    expect(regData.pairing_code).toHaveLength(8);

    // 2. Admin logs in and pairs screen using pairing code (SK0-1 + SK0-4: __Host-session + X-CSRF-Token)
    const adminLoginRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: 'Admin123456!'
      }
    });
    expect(adminLoginRes.statusCode).toBe(200);
    const adminSession = adminLoginRes.cookies.find((c: any) => c.name === '__Host-session');
    const adminCsrf = adminLoginRes.json().csrf_token;
    expect(adminSession).toBeDefined();
    expect(adminCsrf).toBeDefined();

    const pairRes = await serverApp.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: {
        cookie: `__Host-session=${adminSession!.value}`,
        'x-csrf-token': adminCsrf
      },
      payload: { code: regData.pairing_code }
    });
    expect(pairRes.statusCode).toBe(200);

    // 3. Node polls and receives device token + server signing keys
    const pollRes = await netAdapter.fetch(`${serverUrl}/api/v1/player/pairing/${regData.device_id}`, {
      method: 'GET',
      headers: { Authorization: `Poll ${regData.poll_token}` }
    });
    expect(pollRes.status).toBe(200);
    const pollData = await pollRes.json();
    expect(pollData.status).toBe('paired');
    expect(pollData.device_token).toBeDefined();
    expect(pollData.server_signing_keys).toHaveLength(1);

    // 4. Instantiate PlayerCore with paired credentials
    const player = new PlayerCore(netAdapter, keyStoreAdapter, storageAdapter, deviceInfoAdapter, {
      serverUrl,
      caFingerprint: 'dummy-fingerprint',
      nodeName: 'Lobby-Display-Linux',
      deviceId: regData.device_id,
      deviceToken: pollData.device_token
    });
    player.signer.setServerSigningKeys(pollData.server_signing_keys);

    // 5. Node synchronizes manifest
    const syncSuccess = await player.sync.syncManifest();
    expect(syncSuccess).toBe(true);

    const activeManifest = player.sync.getActiveManifest();
    expect(activeManifest).toBeDefined();
    expect(activeManifest?.screen.name).toBe('Layar Utama Lobby');

    // Verify asset was downloaded and saved locally in storage
    const storedAssets = await storageAdapter.listAssets();
    expect(storedAssets.length).toBeGreaterThanOrEqual(1);

    // 6. Node sends telemetry heartbeat via REST fallback
    await player.telemetry.sendHeartbeat();

    // Verify screen status in server DB
    const screen = (serverApp as any).db.getScreenById('screen-lobby-01');
    expect(screen).toBeDefined();
    expect(screen.status).toBe('playing');
  });
});
