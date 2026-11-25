import { describe, it, expect, beforeEach } from 'vitest';
import {
  ClockManager,
  LockManager,
  Scheduler,
  SyncEngine,
  TelemetryManager,
  SignerManager
} from '../src/index.js';
import {
  signManifestObject,
  signCommandObject,
  hashSha256Hex,
  type Manifest,
  type Capabilities
} from '@signage/protocol';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';

describe('Player Core Unit & Integration Suite', () => {
  // Test Keys
  const serverKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const serverJwk = createPublicKey(serverKeys.publicKey).export({ format: 'jwk' });

  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  const mockStorageStore = new Map<string, string>();
  const mockAssetStore = new Map<string, Uint8Array>();

  const mockStorage = {
    getItem: async (k: string) => mockStorageStore.get(k) || null,
    setItem: async (k: string, v: string) => {
      mockStorageStore.set(k, v);
    },
    removeItem: async (k: string) => {
      mockStorageStore.delete(k);
    },
    saveAsset: async (sha: string, data: Uint8Array) => {
      mockAssetStore.set(sha, data);
      return `/local/assets/${sha}`;
    },
    getAssetUri: async (sha: string) => (mockAssetStore.has(sha) ? `/local/assets/${sha}` : null),
    hasAsset: async (sha: string) => mockAssetStore.has(sha),
    listAssets: async () => Array.from(mockAssetStore.keys()),
    deleteAsset: async (sha: string) => {
      mockAssetStore.delete(sha);
    }
  };

  const mockKeyStore = {
    getPublicKeyJwk: async () => deviceJwk,
    signP1363: async (data: string | Uint8Array) => {
      const { signP1363 } = await import('@signage/protocol');
      return signP1363(deviceKeys.privateKey, data);
    }
  };

  const mockDeviceInfo = {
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
    getMode: () => 'desktop',
    getAppVersion: () => '1.0.0',
    getFreeBytes: async () => 10000000000,
    getCpuUsage: async () => 10,
    getMemoryUsage: async () => 25
  };

  describe('ClockManager', () => {
    it('calculates clock offset using RTT midpoint correctly', () => {
      const clock = new ClockManager();
      const reqStart = 1000;
      const serverTime = 5000;
      const resEnd = 1200; // RTT = 200, midpoint = 1100

      clock.updateFromServerTime(serverTime, reqStart, resEnd);
      expect(clock.getOffsetMs()).toBe(5000 - 1100); // 3900ms
      expect(clock.isSynchronized()).toBe(true);
    });
  });

  describe('LockManager (PBKDF2 Verification & Backoff)', () => {
    it('creates verifier and validates correct PIN', async () => {
      const verifier = await LockManager.createVerifier('123456');
      const lock = new LockManager({ recordEvent: async () => {} } as any);
      lock.setPinVerifier(verifier);

      const valid = await lock.verifyPin('123456');
      expect(valid).toBe(true);

      const invalid = await lock.verifyPin('999999');
      expect(invalid).toBe(false);
    });

    it('locks out after 5 consecutive failed attempts', async () => {
      const verifier = await LockManager.createVerifier('123456');
      const lock = new LockManager({ recordEvent: async () => {} } as any);
      lock.setPinVerifier(verifier);

      for (let i = 0; i < 4; i++) {
        expect(await lock.verifyPin('000000')).toBe(false);
        expect(lock.isLockedOut()).toBe(false);
      }

      // 5th failed attempt triggers lockout
      expect(await lock.verifyPin('000000')).toBe(false);
      expect(lock.isLockedOut()).toBe(true);
      expect(lock.getLockoutRemainingSeconds()).toBeGreaterThan(0);

      // Even correct PIN fails when locked out
      expect(await lock.verifyPin('123456')).toBe(false);
    });
  });

  describe('SyncEngine & Cryptographic Manifest Verification', () => {
    let clock: ClockManager;
    let signer: SignerManager;

    beforeEach(() => {
      mockStorageStore.clear();
      mockAssetStore.clear();
      clock = new ClockManager();
      signer = new SignerManager(mockKeyStore, clock, 'dev-1', 'tok-1');
      signer.setServerSigningKeys([{ kid: 'srv-1', jwk: serverJwk }]);
    });

    it('rejects manifest with invalid or tampered signature', async () => {
      const recordedEvents: any[] = [];
      const mockTelemetry = {
        recordEvent: async (kind: string, detail: any) => {
          recordedEvents.push({ kind, detail });
        }
      };

      const testBuffer = Buffer.from('VALID-ASSET-CONTENT');
      const testSha256 = hashSha256Hex(testBuffer);

      const rawManifest: Omit<Manifest, 'sig'> = {
        version: 'v1',
        screen: { name: 'Test', orientation: 'landscape', timezone: 'UTC' },
        root: 'item-1',
        items: {
          'item-1': { id: 'item-1', type: 'image', priority: 0, duration: 10 }
        },
        assets: {},
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        policy: {
          domain_allowlist: [],
          heartbeat_s: 30,
          download_parallel: 2,
          download_window: null,
          volume: 80,
          free_space_min: '5GB'
        },
        keys: [{ kid: 'srv-1', jwk: serverJwk }]
      };

      // Sign with WRONG key (device key instead of server key)
      const invalidManifest = signManifestObject(deviceKeys.privateKey, rawManifest, 'srv-1');

      const mockNet = {
        fetch: async () => ({
          status: 200,
          headers: {},
          json: async () => invalidManifest,
          text: async () => JSON.stringify(invalidManifest),
          arrayBuffer: async () => new ArrayBuffer(0)
        }),
        createWebSocket: () => ({})
      };

      const sync = new SyncEngine(mockNet as any, mockStorage, signer, mockTelemetry as any, 'http://test');
      const success = await sync.syncManifest();

      expect(success).toBe(false);
      expect(sync.getActiveManifest()).toBeNull();
      expect(recordedEvents.some((e) => e.kind === 'manifest_reject')).toBe(true);
    });

    it('downloads assets and activates valid manifest atomically', async () => {
      const mockTelemetry = { recordEvent: async () => {} };

      const assetBuffer = Buffer.from('TEST-IMAGE-DATA');
      const assetSha = hashSha256Hex(assetBuffer);

      const rawManifest: Omit<Manifest, 'sig'> = {
        version: 'v-valid',
        screen: { name: 'Screen Valid', orientation: 'landscape', timezone: 'UTC' },
        root: 'root-item',
        items: {
          'root-item': { id: 'root-item', type: 'image', priority: 1, asset_id: 'a1', duration: 10 }
        },
        assets: {
          a1: {
            url: '/api/v1/player/assets/a1',
            size: assetBuffer.length,
            sha256: assetSha,
            mime: 'image/jpeg'
          }
        },
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        policy: {
          domain_allowlist: [],
          heartbeat_s: 30,
          download_parallel: 2,
          download_window: null,
          volume: 80,
          free_space_min: '5GB'
        },
        keys: [{ kid: 'srv-1', jwk: serverJwk }]
      };

      const signedManifest = signManifestObject(serverKeys.privateKey, rawManifest, 'srv-1');

      let activated = false;
      const mockNet = {
        fetch: async (url: string) => {
          if (url.includes('/manifest')) {
            return {
              status: 200,
              headers: { etag: 'W/"v-valid"' },
              json: async () => signedManifest,
              text: async () => JSON.stringify(signedManifest),
              arrayBuffer: async () => new ArrayBuffer(0)
            };
          }
          if (url.includes('/assets/a1')) {
            const isolatedBuf = assetBuffer.buffer.slice(
              assetBuffer.byteOffset,
              assetBuffer.byteOffset + assetBuffer.byteLength
            );
            return {
              status: 200,
              headers: {},
              json: async () => ({}),
              text: async () => '',
              arrayBuffer: async () => isolatedBuf
            };
          }
          return { status: 404 };
        },
        createWebSocket: () => ({})
      };

      const sync = new SyncEngine(
        mockNet as any,
        mockStorage,
        signer,
        mockTelemetry as any,
        'http://test',
        {
          onManifestActivated: () => {
            activated = true;
          }
        }
      );

      const success = await sync.syncManifest();
      expect(success).toBe(true);
      expect(activated).toBe(true);
      expect(sync.getActiveManifest()?.version).toBe('v-valid');
      expect(mockAssetStore.has(assetSha)).toBe(true);
    });
  });
});
