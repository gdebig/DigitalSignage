import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { signManifestObject, signP1363, hashSha256Hex, type Capabilities, type Manifest } from '@signage/protocol';
import {
  classifyAuthFailure,
  PlayerCore,
  type StorageAdapter,
  type NetAdapter,
  type KeyStoreAdapter,
  type DeviceInfoAdapter,
  type AuthStatus
} from '../src/index.js';
import { createServerSim } from '../../../tools/server-sim/src/index.js';

function createInstrumentedHarness(
  sim: ReturnType<typeof createServerSim>,
  opts: {
    nowProvider?: () => number;
    cachedManifest?: Manifest;
    cachedAssets?: Array<{ sha256: string; data: Uint8Array }>;
  } = {}
) {
  const kv = new Map<string, string>();
  const assets = new Map<string, Uint8Array>();
  kv.set(
    'player_config',
    JSON.stringify({
      serverUrl: 'https://sim.local',
      deviceId: 'dev-sim-1234',
      deviceToken: 'sim_dev_token_valid',
      nodeName: 'Node-N03'
    })
  );
  if (opts.cachedManifest) {
    kv.set('active_manifest', JSON.stringify(opts.cachedManifest));
  }
  if (opts.cachedAssets) {
    for (const a of opts.cachedAssets) {
      assets.set(a.sha256, a.data);
    }
  }

  let removedConfigCount = 0;
  let clearedKeysCount = 0;
  const storage: StorageAdapter = {
    getItem: async (k) => kv.get(k) ?? null,
    setItem: async (k, v) => {
      kv.set(k, v);
    },
    removeItem: async (k) => {
      if (k === 'player_config') removedConfigCount += 1;
      kv.delete(k);
    },
    saveAsset: async (sha, data) => {
      assets.set(sha, data);
      return `/local/${sha}`;
    },
    getAssetUri: async (sha) => (assets.has(sha) ? `/local/${sha}` : null),
    hasAsset: async (sha) => assets.has(sha),
    listAssets: async () => Array.from(assets.keys()),
    deleteAsset: async (sha) => {
      assets.delete(sha);
    }
  };

  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  const keyStore: KeyStoreAdapter & { clearKeys: () => Promise<void> } = {
    getPublicKeyJwk: async () => deviceJwk,
    signP1363: async (data) => signP1363(deviceKeys.privateKey, data),
    clearKeys: async () => {
      clearedKeysCount += 1;
    }
  };

  let lastWs: any = null;
  const net: NetAdapter = {
    fetch: async (url, init) => {
      const parsed = new URL(url);
      const res = await sim.app.inject({
        method: (init?.method as any) || 'GET',
        url: parsed.pathname + parsed.search,
        headers: init?.headers as any,
        payload: init?.body as any
      });
      const headersMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v !== undefined) headersMap[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : String(v);
      }
      return {
        status: res.statusCode,
        headers: headersMap,
        json: async () => res.json(),
        text: async () => res.body,
        arrayBuffer: async () => {
          const raw = res.rawPayload;
          return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        }
      };
    },
    createWebSocket: () => {
      const fakeWs: any = {
        readyState: 1,
        send: () => {},
        close: () => {}
      };
      lastWs = fakeWs;
      return fakeWs;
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
    getMode: () => 'browser',
    getAppVersion: () => '1.0.0',
    getFreeBytes: async () => 10_000_000_000,
    getCpuUsage: async () => 10,
    getMemoryUsage: async () => 20
  };

  const player = new PlayerCore(net, keyStore, storage, deviceInfo, {
    serverUrl: 'https://sim.local',
    nodeName: 'Node-N03',
    deviceId: 'dev-sim-1234',
    deviceToken: 'sim_dev_token_valid',
    nowProvider: opts.nowProvider,
    bootJitterMaxSeconds: 0
  });
  player.signer.setServerSigningKeys([sim.keyInfo]);

  return {
    player,
    kv,
    storage,
    getRemovedConfigCount: () => removedConfigCount,
    getClearedKeysCount: () => clearedKeysCount,
    getLastWs: () => lastWs
  };
}

function makeCachedSignedManifest(sim: ReturnType<typeof createServerSim>) {
  // Use sim's own manifest endpoint in normal mode or craft signed manifest
  const assetBytes = Buffer.from('CACHED-PLAYLIST-IMAGE');
  const assetSha = hashSha256Hex(assetBytes);
  return { assetBytes, assetSha };
}

describe('N0-3 — Auth Failure Classification & Identity Preservation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('classifyAuthFailure() unit matrix (ARCHITECTURE §6 & Kontrak §3/§10)', () => {
    it('classifies every §3 error code and missing-code 401 accurately', () => {
      const serverTime = Date.now();
      expect(classifyAuthFailure({ status: 401, body: { code: 'clock_skew', error: 'skew', server_time: serverTime } })).toMatchObject({
        verdict: 'retry_now',
        code: 'clock_skew',
        serverTimeMs: serverTime
      });
      expect(classifyAuthFailure({ status: 409, body: { code: 'nonce_reused', error: 'replay', server_time: serverTime } })).toMatchObject({
        verdict: 'retry_now',
        code: 'nonce_reused'
      });
      expect(classifyAuthFailure({ status: 401, body: { code: 'device_not_found', error: 'not found', server_time: serverTime } })).toMatchObject({
        verdict: 'unknown_device',
        code: 'device_not_found'
      });
      expect(classifyAuthFailure({ status: 404, body: { code: 'device_not_paired', error: 'not paired', server_time: serverTime } })).toMatchObject({
        verdict: 'unknown_device',
        code: 'device_not_paired'
      });
      expect(classifyAuthFailure({ status: 401, body: { code: 'device_revoked', error: 'revoked', server_time: serverTime } })).toMatchObject({
        verdict: 'revoked',
        code: 'device_revoked'
      });
      expect(classifyAuthFailure({ status: 401, body: { code: 'bad_signature', error: 'sig', server_time: serverTime } })).toMatchObject({
        verdict: 'transient',
        code: 'bad_signature'
      });
      expect(classifyAuthFailure({ status: 401, body: { code: 'bad_request_auth', error: 'hdr', server_time: serverTime } })).toMatchObject({
        verdict: 'transient',
        code: 'bad_request_auth'
      });
      // invalid_token: transient on 1st & 2nd, unknown_device on 3rd consecutive
      expect(classifyAuthFailure({ status: 401, body: { code: 'invalid_token', error: 'tok', server_time: serverTime }, consecutiveInvalidTokenCount: 1 }).verdict).toBe('transient');
      expect(classifyAuthFailure({ status: 401, body: { code: 'invalid_token', error: 'tok', server_time: serverTime }, consecutiveInvalidTokenCount: 2 }).verdict).toBe('transient');
      expect(classifyAuthFailure({ status: 401, body: { code: 'invalid_token', error: 'tok', server_time: serverTime }, consecutiveInvalidTokenCount: 3 }).verdict).toBe('unknown_device');
      // 401 without code (legacy server) -> transient
      expect(classifyAuthFailure({ status: 401, body: { error: 'Unauthorized' } })).toMatchObject({
        verdict: 'transient',
        code: null
      });
      expect(classifyAuthFailure({ status: 401, body: null })).toMatchObject({
        verdict: 'transient',
        code: null
      });
    });
  });

  describe('server-sim integration across 4 fault modes (identity NEVER wiped)', () => {
    it('1) clock_skew: corrects offset from 401 server_time, retries once, succeeds 200, keeps cache & identity intact', async () => {
      const sim = createServerSim({ fault: 'clock_skew', clockOffsetMs: 0 });
      await sim.app.ready();
      const skewMs = 3600 * 1000;
      const harness = createInstrumentedHarness(sim, {
        nowProvider: () => Date.now() + skewMs
      });

      try {
        // Call syncManifest directly WITHOUT prior /healthz bootstrap -> hits 401 clock_skew first, then retries once!
        const ok = await harness.player.sync.syncManifest();
        expect(ok).toBe(true);
        expect(harness.player.getAuthStatus()).toBe('OK');
        expect(harness.player.sync.getActiveManifest()).not.toBeNull();
        expect(harness.kv.has('player_config')).toBe(true);
        expect(harness.getRemovedConfigCount()).toBe(0);
        expect(harness.getClearedKeysCount()).toBe(0);
      } finally {
        harness.player.stop();
        await sim.app.close();
      }
    });

    it('2) device_not_found: transitions to IDENTITY_UNKNOWN, keeps cached manifest playing, logs identity_unknown once, preserves identity', async () => {
      const sim = createServerSim({ fault: 'none' });
      await sim.app.ready();
      const harness = createInstrumentedHarness(sim);

      try {
        // First sync valid manifest into local cache
        expect(await harness.player.sync.syncManifest()).toBe(true);
        const cachedVersion = harness.player.sync.getActiveManifest()!.version;

        // Now server loses device (DB wiped / unknown) -> --fault device_not_found
        sim.setFault('device_not_found');

        const statuses: AuthStatus[] = [];
        const recordedEvents: Array<{ kind: string; detail: any }> = [];
        harness.player.setOnAuthStatusChange((status) => statuses.push(status));
        const origRecord = harness.player.telemetry.recordEvent.bind(harness.player.telemetry);
        harness.player.telemetry.recordEvent = async (kind, detail) => {
          recordedEvents.push({ kind, detail });
          return origRecord(kind, detail);
        };

        // Trigger sync twice -> event MUST be recorded only once
        expect(await harness.player.sync.syncManifest()).toBe(false);
        expect(await harness.player.sync.syncManifest()).toBe(false);

        expect(harness.player.getAuthStatus()).toBe('IDENTITY_UNKNOWN');
        expect(statuses).toContain('IDENTITY_UNKNOWN');
        // Cached manifest MUST remain active & playing
        expect(harness.player.sync.getActiveManifest()?.version).toBe(cachedVersion);
        // identity_unknown recorded exactly once
        expect(recordedEvents.filter((e) => e.kind === 'identity_unknown')).toHaveLength(1);
        // Identity MUST NOT be deleted
        expect(harness.kv.has('player_config')).toBe(true);
        expect(harness.getRemovedConfigCount()).toBe(0);
        expect(harness.getClearedKeysCount()).toBe(0);
      } finally {
        harness.player.stop();
        await sim.app.close();
      }
    });

    it('3) device_revoked: transitions to REVOKED, notifies neutral screen, logs identity_revoked once, preserves identity', async () => {
      const sim = createServerSim({ fault: 'none' });
      await sim.app.ready();
      const harness = createInstrumentedHarness(sim);

      try {
        expect(await harness.player.sync.syncManifest()).toBe(true);

        sim.setFault('device_revoked');

        const statuses: AuthStatus[] = [];
        const recordedEvents: Array<{ kind: string; detail: any }> = [];
        harness.player.setOnAuthStatusChange((status) => statuses.push(status));
        const origRecord = harness.player.telemetry.recordEvent.bind(harness.player.telemetry);
        harness.player.telemetry.recordEvent = async (kind, detail) => {
          recordedEvents.push({ kind, detail });
          return origRecord(kind, detail);
        };

        expect(await harness.player.sync.syncManifest()).toBe(false);
        expect(await harness.player.sync.syncManifest()).toBe(false);

        expect(harness.player.getAuthStatus()).toBe('REVOKED');
        expect(statuses).toContain('REVOKED');
        expect(recordedEvents.filter((e) => e.kind === 'identity_revoked')).toHaveLength(1);
        // Identity MUST remain intact even when REVOKED (Kontrak §10.4)
        expect(harness.kv.has('player_config')).toBe(true);
        expect(harness.getRemovedConfigCount()).toBe(0);
        expect(harness.getClearedKeysCount()).toBe(0);
      } finally {
        harness.player.stop();
        await sim.app.close();
      }
    });

    it('4) nonce_reused: retries once with fresh nonce and preserves identity & cache', async () => {
      const sim = createServerSim({ fault: 'nonce_reused', faultOnce: true });
      await sim.app.ready();
      const harness = createInstrumentedHarness(sim);

      try {
        // First request hits 409 nonce_reused -> retries once with fresh nonce -> 200 OK
        const ok = await harness.player.sync.syncManifest();
        expect(ok).toBe(true);
        expect(harness.player.getAuthStatus()).toBe('OK');
        expect(harness.player.sync.getActiveManifest()).not.toBeNull();
        expect(harness.kv.has('player_config')).toBe(true);
        expect(harness.getRemovedConfigCount()).toBe(0);
        expect(harness.getClearedKeysCount()).toBe(0);
      } finally {
        harness.player.stop();
        await sim.app.close();
      }
    });

    it('also transitions to REVOKED on WebSocket bye{reason:revoked} without deleting identity', async () => {
      const sim = createServerSim({ fault: 'none' });
      await sim.app.ready();
      const harness = createInstrumentedHarness(sim);

      try {
        const statuses: AuthStatus[] = [];
        harness.player.setOnAuthStatusChange((s) => statuses.push(s));
        harness.player.connection.start();

        const ws = harness.getLastWs();
        expect(ws).not.toBeNull();
        ws.onmessage?.({
          data: JSON.stringify({ v: 1, t: 'bye', id: 'bye-1', ts: Date.now(), p: { reason: 'revoked' } })
        });
        await Promise.resolve();

        expect(harness.player.getAuthStatus()).toBe('REVOKED');
        expect(statuses).toContain('REVOKED');
        expect(harness.kv.has('player_config')).toBe(true);
        expect(harness.getRemovedConfigCount()).toBe(0);
        expect(harness.getClearedKeysCount()).toBe(0);
      } finally {
        harness.player.stop();
        await sim.app.close();
      }
    });
  });

  describe('Static guard on apps/web/src/main.ts', () => {
    it('does NOT auto-wipe player_config or clearKeys inside setOnDeviceUnpaired', () => {
      const mainSrc = readFileSync(
        fileURLToPath(new URL('../../../apps/web/src/main.ts', import.meta.url)),
        'utf8'
      );
      const unpairIdx = mainSrc.indexOf('setOnDeviceUnpaired');
      if (unpairIdx !== -1) {
        const snippet = mainSrc.slice(unpairIdx, unpairIdx + 500);
        expect(snippet).not.toContain("removeItem('player_config')");
        expect(snippet).not.toContain('clearKeys()');
      }
      expect(mainSrc).toContain('setOnAuthStatusChange');
      expect(mainSrc).toContain('IDENTITY_UNKNOWN');
      expect(mainSrc).toContain('REVOKED');
    });
  });
});
