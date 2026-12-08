import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  BACKOFF_INITIAL_SECONDS,
  BACKOFF_MAX_SECONDS,
  BACKOFF_JITTER_RATIO,
  WS_RECONNECT_LONG_INTERVAL_SECONDS,
  type Capabilities
} from '@signage/protocol';
import {
  ClockManager,
  ConnectionManager,
  SignerManager,
  SyncEngine,
  computeBackoffDelayMs,
  computeInitialBootJitterMs,
  parseRetryAfterMs,
  type NetAdapter,
  type StorageAdapter,
  type DeviceInfoAdapter
} from '../src/index.js';

function createMockDeviceInfo(): DeviceInfoAdapter {
  return {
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
}

function createMockStorage(): StorageAdapter {
  const kv = new Map<string, string>();
  const assets = new Map<string, Uint8Array>();
  return {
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
}

function createMockSigner(clock: ClockManager): SignerManager {
  return new SignerManager(
    {
      getPublicKeyJwk: async () => ({ kty: 'EC', crv: 'P-256' }),
      signP1363: async () => 'dummy-sig'
    },
    clock,
    'dev-conn-01',
    'tok-conn-01'
  );
}

describe('N0-4 — Server-Friendly Connection Backoff, Boot Jitter, Retry-After & Socket Hygiene', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('computes deterministic exponential backoff 1 -> 60s with ±20% jitter using injected RNG and honors Retry-After', () => {
    expect(BACKOFF_INITIAL_SECONDS).toBe(1);
    expect(BACKOFF_MAX_SECONDS).toBe(60);
    expect(BACKOFF_JITTER_RATIO).toBe(0.2);

    // Midpoint RNG (0.5) => 0% jitter: exact 1, 2, 4, 8, 16, 32, 60, 60 s
    const exactSchedule = [0, 1, 2, 3, 4, 5, 6, 7].map((attempt) =>
      computeBackoffDelayMs(attempt, () => 0.5)
    );
    expect(exactSchedule).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);

    // Min RNG (0.0) => -20% jitter
    const minSchedule = [0, 1, 2, 3, 4, 5, 6].map((attempt) =>
      computeBackoffDelayMs(attempt, () => 0)
    );
    expect(minSchedule).toEqual([800, 1600, 3200, 6400, 12800, 25600, 48000]);

    // Max RNG (1.0) => +20% jitter
    const maxSchedule = [0, 1, 2, 3, 4, 5, 6].map((attempt) =>
      computeBackoffDelayMs(attempt, () => 1)
    );
    expect(maxSchedule).toEqual([1200, 2400, 4800, 9600, 19200, 38400, 72000]);

    // Retry-After override must take precedence when larger than backoff
    expect(computeBackoffDelayMs(0, () => 0.5, 45_000)).toBe(45_000);
    expect(computeBackoffDelayMs(6, () => 0.5, 10_000)).toBe(60_000);
  });

  it('parses Retry-After headers (delta-seconds and HTTP-date) accurately', () => {
    const nowMs = Date.parse('2026-12-08T09:00:00.000Z');
    expect(parseRetryAfterMs('45', nowMs)).toBe(45_000);
    expect(parseRetryAfterMs(120, nowMs)).toBe(120_000);
    expect(parseRetryAfterMs('Tue, 08 Dec 2026 09:01:30 GMT', nowMs)).toBe(90_000);
    expect(parseRetryAfterMs('0', nowMs)).toBeNull();
    expect(parseRetryAfterMs('invalid-value', nowMs)).toBeNull();
    expect(parseRetryAfterMs(undefined, nowMs)).toBeNull();
  });

  it('spreads 50 simulated clients booting simultaneously across >= 15 seconds (0–15s boot jitter)', () => {
    vi.useFakeTimers();
    const CLIENT_COUNT = 50;
    const connectTimestamps: number[] = [];
    const managers: ConnectionManager[] = [];
    const startTime = Date.now();

    for (let i = 0; i < CLIENT_COUNT; i++) {
      // Stratified deterministic RNG covering [0, 1] across 50 clients
      const deterministicRng = () => i / (CLIENT_COUNT - 1);
      const clock = new ClockManager();
      const signer = createMockSigner(clock);
      const net: NetAdapter = {
        fetch: async () => ({
          status: 200,
          headers: {},
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0)
        }),
        createWebSocket: () => {
          connectTimestamps.push(Date.now() - startTime);
          return { readyState: 1, send: () => {}, close: () => {} };
        }
      };

      const mgr = new ConnectionManager(
        net,
        clock,
        signer,
        createMockDeviceInfo(),
        'https://signage.local',
        `dev-fleet-${i}`,
        {},
        { rng: deterministicRng }
      );
      managers.push(mgr);
      mgr.start();
    }

    vi.advanceTimersByTime(16_000);

    for (const m of managers) m.stop();

    expect(connectTimestamps).toHaveLength(CLIENT_COUNT);
    const minT = Math.min(...connectTimestamps);
    const maxT = Math.max(...connectTimestamps);
    expect(minT).toBe(0);
    expect(maxT).toBeGreaterThanOrEqual(15_000);
    expect(maxT - minT).toBeGreaterThanOrEqual(15_000);

    // Ensure no thundering herd in the first second
    const firstSecondCount = connectTimestamps.filter((t) => t < 1000).length;
    expect(firstSecondCount).toBeLessThan(10);

    // Direct helper check
    expect(computeInitialBootJitterMs(() => 0)).toBe(0);
    expect(computeInitialBootJitterMs(() => 1)).toBe(15_000);
  });

  it('closes the previous WebSocket cleanly before creating a new socket and ignores late close from stale socket', () => {
    vi.useFakeTimers();
    const createdSockets: Array<{
      id: number;
      readyState: number;
      closeCount: number;
      onopen?: any;
      onclose?: any;
      onerror?: any;
      onmessage?: any;
      send: () => void;
      close: () => void;
    }> = [];

    const clock = new ClockManager();
    const signer = createMockSigner(clock);
    const net: NetAdapter = {
      fetch: async () => ({
        status: 200,
        headers: {},
        json: async () => ({}),
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0)
      }),
      createWebSocket: () => {
        const sock: any = {
          id: createdSockets.length + 1,
          readyState: 1,
          closeCount: 0,
          send: () => {},
          close() {
            sock.closeCount += 1;
            sock.readyState = 3;
          }
        };
        createdSockets.push(sock);
        return sock;
      }
    };

    const mgr = new ConnectionManager(
      net,
      clock,
      signer,
      createMockDeviceInfo(),
      'https://signage.local',
      'dev-dup-01',
      {},
      { rng: () => 0.5, bootJitterMaxSeconds: 0 }
    );

    try {
      mgr.start();
      expect(createdSockets).toHaveLength(1);
      const sock1 = createdSockets[0];
      const oldOnClose = sock1.onclose;

      // Force a new WS attempt while sock1 is still open
      mgr.reconnectNow();
      expect(createdSockets).toHaveLength(2);
      // Old socket MUST have been closed and detached
      expect(sock1.closeCount).toBe(1);
      expect(sock1.onclose).toBeNull();

      // Even if old onclose fires late, it must NOT disconnect or replace sock2
      const sock2 = createdSockets[1];
      sock2.onopen?.();
      expect(mgr.isConnected()).toBe(true);
      oldOnClose?.();
      expect(mgr.isConnected()).toBe(true);
      expect(createdSockets).toHaveLength(2);
    } finally {
      mgr.stop();
    }
  });

  it('falls back to 30s polling after 3 WS failures and retries WS every 5 minutes (300s), not 15s', () => {
    vi.useFakeTimers();
    const createdSockets: any[] = [];
    const pollTicks: string[] = [];

    const clock = new ClockManager();
    const signer = createMockSigner(clock);
    const net: NetAdapter = {
      fetch: async () => ({
        status: 200,
        headers: {},
        json: async () => ({}),
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0)
      }),
      createWebSocket: () => {
        const sock: any = {
          readyState: 0,
          send: () => {},
          close: () => {
            sock.readyState = 3;
          }
        };
        createdSockets.push(sock);
        return sock;
      }
    };

    const mgr = new ConnectionManager(
      net,
      clock,
      signer,
      createMockDeviceInfo(),
      'https://signage.local',
      'dev-fallback-01',
      {
        onManifestChanged: (v) => pollTicks.push(v)
      },
      { rng: () => 0.5, bootJitterMaxSeconds: 0 }
    );

    try {
      mgr.start();
      // Attempt 1 fails immediately -> backoff 1s
      expect(createdSockets).toHaveLength(1);
      createdSockets[0].onclose?.();
      expect(mgr.getMode()).toBe('ws');

      // After 999ms, still waiting; at 1000ms, attempt 2 fires
      vi.advanceTimersByTime(999);
      expect(createdSockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(createdSockets).toHaveLength(2);

      // Attempt 2 fails -> backoff 2s
      createdSockets[1].onclose?.();
      expect(mgr.getMode()).toBe('ws');
      vi.advanceTimersByTime(1999);
      expect(createdSockets).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(createdSockets).toHaveLength(3);

      // Attempt 3 fails -> falls back to polling mode (30s) + 5-min WS restore!
      createdSockets[2].onclose?.();
      expect(mgr.getMode()).toBe('polling');

      // Advance 29s: no poll tick yet, and NO spurious 15s WS retry!
      vi.advanceTimersByTime(29_000);
      expect(pollTicks).toHaveLength(0);
      expect(createdSockets).toHaveLength(3);

      // At 30s: first polling tick fires, still no WS retry
      vi.advanceTimersByTime(1_000);
      expect(pollTicks).toHaveLength(1);
      expect(createdSockets).toHaveLength(3);

      // Advance to 4m59s total in polling mode: polling ticks continue every 30s, still no WS retry
      vi.advanceTimersByTime(WS_RECONNECT_LONG_INTERVAL_SECONDS * 1000 - 31_000);
      expect(createdSockets).toHaveLength(3);
      expect(pollTicks.length).toBeGreaterThanOrEqual(9);

      // At 5 minutes (300s): WS restore attempt fires!
      vi.advanceTimersByTime(1_000);
      expect(createdSockets).toHaveLength(4);
    } finally {
      mgr.stop();
    }
  });

  it('honors HTTP 429 Retry-After in SyncEngine and propagates cooldown to ConnectionManager', async () => {
    vi.useFakeTimers();
    const clock = new ClockManager();
    const signer = createMockSigner(clock);
    const storage = createMockStorage();

    let fetchCount = 0;
    let return429 = true;
    const net: NetAdapter = {
      fetch: async () => {
        fetchCount += 1;
        if (return429) {
          return {
            status: 429,
            headers: { 'retry-after': '45' },
            json: async () => ({ error: 'Too Many Requests' }),
            text: async () => '',
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        return {
          status: 304,
          headers: {},
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      },
      createWebSocket: () => ({ readyState: 1, send: () => {}, close: () => {} })
    };

    const retryAfterNotices: number[] = [];
    const sync = new SyncEngine(
      net,
      storage,
      signer,
      { recordEvent: async () => {} } as any,
      'https://signage.local',
      {
        onRetryAfter: (ms) => retryAfterNotices.push(ms)
      },
      clock
    );

    // First sync gets 429 Retry-After: 45
    expect(await sync.syncManifest()).toBe(false);
    expect(fetchCount).toBe(1);
    expect(retryAfterNotices).toEqual([45_000]);

    // Calling syncManifest again during 45s cooldown MUST NOT hit network
    vi.advanceTimersByTime(20_000);
    expect(await sync.syncManifest()).toBe(false);
    expect(fetchCount).toBe(1);

    // After 45s cooldown expires, syncManifest hits network again and succeeds
    return429 = false;
    vi.advanceTimersByTime(25_000);
    expect(await sync.syncManifest()).toBe(true);
    expect(fetchCount).toBe(2);
    sync.stop();
  });
});
