import { describe, it, expect, afterEach, vi } from 'vitest';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { signP1363, type Capabilities } from '@signage/protocol';
import {
  ClockManager,
  CLOCK_ANCHOR_STORAGE_KEY,
  PlayerCore,
  type StorageAdapter,
  type NetAdapter,
  type KeyStoreAdapter,
  type DeviceInfoAdapter
} from '../src/index.js';
import { createServerSim } from '../../../tools/server-sim/src/index.js';

function createMemoryStorage(): { storage: StorageAdapter; kv: Map<string, string>; assets: Map<string, Uint8Array> } {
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
      return `/local/${sha}`;
    },
    getAssetUri: async (sha) => (assets.has(sha) ? `/local/${sha}` : null),
    hasAsset: async (sha) => assets.has(sha),
    listAssets: async () => Array.from(assets.keys()),
    deleteAsset: async (sha) => {
      assets.delete(sha);
    }
  };
  return { storage, kv, assets };
}

describe('N0-2 — Reliable ClockManager (Monotonic Anchor, /healthz Bootstrap & clock_skew Recovery)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('never rolls back now() when system clock jumps backward by 10 years after persisting anchor', async () => {
    const { storage, kv } = createMemoryStorage();
    const authorativeTime2026 = Date.parse('2026-12-03T10:00:00.000Z');
    const tenYearsEarlier2016 = Date.parse('2016-12-03T10:00:00.000Z');

    // Session 1: synced with 2026 server time and persisted anchor
    const clock1 = new ClockManager(() => authorativeTime2026);
    clock1.updateFromServerTime(authorativeTime2026);
    const saved = await clock1.persistAnchor(storage);
    expect(saved.server_ms).toBe(authorativeTime2026);
    expect(kv.has(CLOCK_ANCHOR_STORAGE_KEY)).toBe(true);

    // Session 2 (reboot after RTC battery loss): system clock rolled back 10 years to 2016
    const clock2 = new ClockManager(() => tenYearsEarlier2016);
    const loaded = await clock2.loadAnchor(storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.server_ms).toBe(authorativeTime2026);

    // now() MUST NOT go backward below anchor.server_ms
    expect(clock2.now()).toBeGreaterThanOrEqual(authorativeTime2026);
    expect(clock2.getCorrectedTimeMs()).toBe(clock2.now());
  });

  it('bootstraps offset from GET /healthz (200 or 503), persists anchor, and handles offline gracefully', async () => {
    const { storage, kv } = createMemoryStorage();
    const serverTimeMs = Date.parse('2026-12-03T12:00:00.000Z');
    const skewedNodeNow = serverTimeMs + 3600 * 1000; // +1 hour ahead

    const clock = new ClockManager(() => skewedNodeNow);
    const mockNet: Pick<NetAdapter, 'fetch'> = {
      fetch: async (url) => {
        expect(url).toBe('https://signage.local/healthz');
        return {
          status: 503, // Even on 503, X-Server-Time / timestamp allows clock bootstrap
          headers: { 'x-server-time': String(serverTimeMs) },
          json: async () => ({ status: 'fail', timestamp: serverTimeMs, database: 'down' }),
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
    };

    const ok = await clock.bootstrapFromHealthz('https://signage.local/', mockNet, storage);
    expect(ok).toBe(true);
    expect(clock.isSynchronized()).toBe(true);
    expect(Math.abs(clock.now() - serverTimeMs)).toBeLessThan(100);
    expect(clock.getOffsetMs()).toBe(-3600 * 1000);

    const persisted = JSON.parse(kv.get(CLOCK_ANCHOR_STORAGE_KEY)!);
    expect(persisted.server_ms).toBe(serverTimeMs);
    expect(persisted.saved_wall_ms).toBe(skewedNodeNow);

    // Offline / network error returns false without throwing
    const offlineNet: Pick<NetAdapter, 'fetch'> = {
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      }
    };
    const offlineOk = await clock.bootstrapFromHealthz('https://signage.local', offlineNet, storage);
    expect(offlineOk).toBe(false);
  });

  it('persists clock_anchor periodically every 60 seconds and stops cleanly', async () => {
    vi.useFakeTimers();
    const { storage, kv } = createMemoryStorage();
    let currentWall = Date.parse('2026-12-03T12:00:00.000Z');
    const clock = new ClockManager(() => currentWall);
    clock.updateFromServerTime(currentWall);

    clock.startPeriodicAnchorPersistence(storage, 60_000);
    try {
      // Advance 60s -> first periodic persist
      currentWall += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      const first = JSON.parse(kv.get(CLOCK_ANCHOR_STORAGE_KEY)!);
      expect(first.server_ms).toBe(currentWall);

      // Advance another 60s -> anchor advances monotonically
      currentWall += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      const second = JSON.parse(kv.get(CLOCK_ANCHOR_STORAGE_KEY)!);
      expect(second.server_ms).toBe(currentWall);
      expect(second.server_ms).toBeGreaterThan(first.server_ms);
    } finally {
      clock.stopPeriodicAnchorPersistence();
    }

    const afterStopAnchor = kv.get(CLOCK_ANCHOR_STORAGE_KEY);
    currentWall += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(kv.get(CLOCK_ANCHOR_STORAGE_KEY)).toBe(afterStopAnchor);
  });

  it('integration with server-sim --fault clock_skew: node with +1h skewed clock bootstraps /healthz first and ends up connected with active manifest', async () => {
    const sim = createServerSim({ fault: 'clock_skew', clockOffsetMs: 0 });
    await sim.app.ready();

    const { storage, kv } = createMemoryStorage();
    const deviceKeys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

    const callOrder: string[] = [];
    const nodeSkewMs = 3600 * 1000; // Node local clock is +1 hour ahead of server!

    const net: NetAdapter = {
      fetch: async (url, init) => {
        const parsed = new URL(url);
        callOrder.push(parsed.pathname);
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
          send: (raw: string) => {
            const msg = JSON.parse(raw);
            if (msg.t === 'hello') {
              fakeWs.onmessage?.({
                data: JSON.stringify({
                  v: 1,
                  t: 'welcome',
                  id: 'w-1',
                  ts: Date.now(),
                  p: { server_time: Date.now(), heartbeat_s: 30, manifest_version: 'sim-manifest-v1' }
                })
              });
            }
          },
          close: () => {}
        };
        setTimeout(() => fakeWs.onopen?.(), 5);
        return fakeWs;
      }
    };

    const keyStore: KeyStoreAdapter = {
      getPublicKeyJwk: async () => deviceJwk,
      signP1363: async (data) => signP1363(deviceKeys.privateKey, data)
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

    // Confirm skewed clock WITHOUT bootstrap fails with 401 clock_skew on server-sim
    const rawSkewRes = await sim.app.inject({
      method: 'GET',
      url: '/api/v1/player/manifest',
      headers: {
        authorization: 'Device sim_dev_token_valid',
        'x-device-id': 'dev-sim-1234',
        'x-ts': String(Math.floor((Date.now() + nodeSkewMs) / 1000)),
        'x-nonce': 'raw-skew-check',
        'x-sig': 'dummy'
      }
    });
    expect(rawSkewRes.statusCode).toBe(401);
    expect(rawSkewRes.json().code).toBe('clock_skew');

    const player = new PlayerCore(net, keyStore, storage, deviceInfo, {
      serverUrl: 'https://sim.local',
      nodeName: 'Skewed-Clock-Node',
      deviceId: 'dev-sim-1234',
      deviceToken: 'sim_dev_token_valid',
      nowProvider: () => Date.now() + nodeSkewMs,
      bootJitterMaxSeconds: 0
    });
    player.signer.setServerSigningKeys([sim.keyInfo]);

    try {
      await player.start();
      // Allow eager sync & WS onopen to complete
      await new Promise((r) => setTimeout(r, 80));

      // 1. /healthz MUST be called BEFORE the first signed /api/v1/player/manifest request
      expect(callOrder[0]).toBe('/healthz');
      expect(callOrder).toContain('/api/v1/player/manifest');

      // 2. Clock is synchronized & offset corrected (~ -1 hour)
      expect(player.clock.isSynchronized()).toBe(true);
      expect(Math.abs(player.clock.getOffsetMs() + nodeSkewMs)).toBeLessThan(2000);

      // 3. Node ended up connected with active manifest synced & clock_anchor persisted
      expect(player.connection.isConnected()).toBe(true);
      expect(player.sync.getActiveManifest()).not.toBeNull();
      expect(player.sync.getActiveManifest()!.version).toBe('sim-manifest-v1');
      expect(kv.has(CLOCK_ANCHOR_STORAGE_KEY)).toBe(true);
    } finally {
      player.stop();
      await sim.app.close();
    }
  });
});
