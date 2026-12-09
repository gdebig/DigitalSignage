import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import {
  ClockManager,
  PlayerCore,
  Renderer,
  Scheduler,
  attachMediaFailureGuard,
  type MediaLikeElement
} from '../src/index.js';
import type { Capabilities, HeartbeatPayload, Manifest, ManifestItem } from '@signage/protocol';

const NODE_ROOT = resolve(import.meta.dirname, '../../..');

function createBaseManifest(items: Record<string, ManifestItem>, root = 'root-pl'): Manifest {
  return {
    version: 'v-n08-1',
    screen: { name: 'Lobby-N08', orientation: 'landscape', timezone: 'UTC' },
    root,
    items,
    assets: {
      'asset-bad': {
        url: '/api/v1/player/assets/asset-bad',
        size: 128,
        sha256: 'sha-bad',
        mime: 'video/mp4'
      },
      'asset-good': {
        url: '/api/v1/player/assets/asset-good',
        size: 256,
        sha256: 'sha-good',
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
    keys: [],
    sig: { kid: 'k1', alg: 'ES256', value: 'sig' }
  };
}

function createFakeMediaElement(tagName: 'VIDEO' | 'IMG' | 'IFRAME'): MediaLikeElement & {
  emit: (event: string) => void;
  listeners: Map<string, Set<() => void>>;
} {
  const listeners = new Map<string, Set<() => void>>();
  return {
    tagName,
    complete: false,
    naturalWidth: 0,
    readyState: 0,
    networkState: 0,
    error: null,
    listeners,
    addEventListener(type: string, handler: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(handler);
    },
    removeEventListener(type: string, handler: () => void) {
      listeners.get(type)?.delete(handler);
    },
    emit(type: string) {
      for (const fn of Array.from(listeners.get(type) ?? [])) {
        fn();
      }
    }
  };
}

function createPlayerHarness(assetUris: Record<string, string>) {
  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  const kv = new Map<string, string>();
  const storage = {
    getItem: async (k: string) => kv.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      kv.set(k, v);
    },
    removeItem: async (k: string) => {
      kv.delete(k);
    },
    saveAsset: async (sha: string) => `/local/${sha}`,
    getAssetUri: async (sha: string) => assetUris[sha] ?? null,
    hasAsset: async (sha: string) => Boolean(assetUris[sha]),
    listAssets: async () => Object.keys(assetUris),
    deleteAsset: async () => {}
  };

  const keyStore = {
    getPublicKeyJwk: async () => deviceJwk,
    signP1363: async () => 'mock-sig'
  };

  const sentHeartbeats: HeartbeatPayload[] = [];
  const sentEvents: Array<{ kind: string; detail: Record<string, unknown> }> = [];

  const net = {
    fetch: async (url: string, opts?: { body?: string }) => {
      if (url.endsWith('/api/v1/player/status') && opts?.body) {
        sentHeartbeats.push(JSON.parse(opts.body) as HeartbeatPayload);
        return {
          status: 200,
          headers: {},
          json: async () => ({ ok: true }),
          text: async () => '{"ok":true}',
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
      if (url.endsWith('/api/v1/player/events') && opts?.body) {
        sentEvents.push(JSON.parse(opts.body));
        return {
          status: 200,
          headers: {},
          json: async () => ({ ok: true }),
          text: async () => '{"ok":true}',
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      }
      return {
        status: 200,
        headers: {},
        json: async () => ({}),
        text: async () => '{}',
        arrayBuffer: async () => new ArrayBuffer(0)
      };
    },
    createWebSocket: () => ({
      close: () => {},
      send: () => {}
    })
  };

  const deviceInfo = {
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
    getMode: () => 'web',
    getAppVersion: () => '1.0.0',
    getFreeBytes: async () => 1_000_000_000,
    getCpuUsage: async () => 12,
    getMemoryUsage: async () => 34
  };

  const player = new PlayerCore(net as any, keyStore, storage, deviceInfo, {
    serverUrl: 'http://127.0.0.1:3000',
    nodeName: 'Node-N08',
    deviceId: 'dev-n08',
    deviceToken: 'tok-n08',
    bootJitterMaxSeconds: 0
  });

  return { player, sentHeartbeats, sentEvents };
}

describe('N0-8 Cadangan tampilan & lewati item rusak', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('menyediakan apps/web/public/fallback.html identik dengan deploy/linux/fallback.html & merendernya saat playlist kosong', async () => {
    const publicFallbackPath = resolve(NODE_ROOT, 'apps/web/public/fallback.html');
    const deployFallbackPath = resolve(NODE_ROOT, 'deploy/linux/fallback.html');

    expect(existsSync(publicFallbackPath)).toBe(true);
    expect(readFileSync(publicFallbackPath, 'utf8')).toBe(readFileSync(deployFallbackPath, 'utf8'));

    const clock = new ClockManager(() => 1_700_000_000_000);
    const transitions: Array<ManifestItem | null> = [];
    const scheduler = new Scheduler(clock, {
      onItemChange: (item) => transitions.push(item)
    });

    const emptyManifest = createBaseManifest({
      'root-pl': { id: 'root-pl', type: 'playlist', priority: 1, children: [] }
    });
    scheduler.setManifest(emptyManifest);

    expect(transitions).toEqual([null]);
    expect(scheduler.getCurrentItem()).toBeNull();

    const renderer = new Renderer({
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
      saveAsset: async () => '',
      getAssetUri: async () => null,
      hasAsset: async () => false,
      listAssets: async () => [],
      deleteAsset: async () => {}
    });
    renderer.setManifest(emptyManifest);

    const html = await renderer.renderItem(null);
    expect(html.trim().length).toBeGreaterThan(0);
    expect(html).toContain('data-signage-fallback="true"');
    expect(html).toContain('/fallback.html');
  });

  it('melewati item dengan aset hilang/rusak ≤ 2 dtk, mencatat render_error, dan menaikkan error_count pada heartbeat', async () => {
    const { player, sentHeartbeats, sentEvents } = createPlayerHarness({
      'sha-good': '/local/assets/sha-good.jpg'
    });

    const manifest = createBaseManifest({
      'root-pl': {
        id: 'root-pl',
        type: 'playlist',
        priority: 1,
        children: ['item-bad', 'item-good']
      },
      'item-bad': {
        id: 'item-bad',
        type: 'video',
        asset_id: 'asset-bad',
        duration: 30,
        priority: 1
      },
      'item-good': {
        id: 'item-good',
        type: 'image',
        asset_id: 'asset-good',
        duration: 15,
        priority: 1
      }
    });

    const renderedItems: Array<string | null> = [];
    const renderedHtmls: string[] = [];

    player.setOnItemChange(async (item) => {
      renderedItems.push(item ? item.id : null);
      const html = await player.renderer.renderItem(item);
      renderedHtmls.push(html);
    });

    const t0 = Date.now();
    player.renderer.setManifest(manifest);
    player.scheduler.setManifest(manifest);

    // Tunggu microtask render selesai
    await new Promise((r) => setTimeout(r, 20));
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThanOrEqual(2000);
    expect(renderedItems).toEqual(['item-bad', 'item-good']);
    expect(player.scheduler.getCurrentItem()?.id).toBe('item-good');
    expect(renderedHtmls.at(-1)).toContain('/local/assets/sha-good.jpg');
    expect(player.telemetry.getErrorCount()).toBe(1);

    await player.telemetry.sendHeartbeat();
    expect(sentHeartbeats.length).toBe(1);
    expect(sentHeartbeats[0].error_count).toBe(1);
    expect(sentEvents.some((e) => e.kind === 'render_error' && e.detail.item_id === 'item-bad')).toBe(true);
  });

  it('menampilkan fallback.html (tidak pernah kosong) bila semua item gagal & me-reset saat manifest baru tiba', async () => {
    const { player, sentHeartbeats, sentEvents } = createPlayerHarness({});

    const manifest = createBaseManifest({
      'root-pl': {
        id: 'root-pl',
        type: 'playlist',
        priority: 1,
        children: ['item-bad-1', 'item-bad-2']
      },
      'item-bad-1': {
        id: 'item-bad-1',
        type: 'video',
        asset_id: 'asset-bad',
        duration: 20,
        priority: 1
      },
      'item-bad-2': {
        id: 'item-bad-2',
        type: 'image',
        asset_id: 'asset-bad',
        duration: 20,
        priority: 1
      }
    });

    let lastHtml = '';
    player.setOnItemChange(async (item) => {
      lastHtml = await player.renderer.renderItem(item);
    });

    player.renderer.setManifest(manifest);
    player.scheduler.setManifest(manifest);
    await new Promise((r) => setTimeout(r, 30));

    expect(player.scheduler.getCurrentItem()).toBeNull();
    expect(lastHtml).toContain('data-signage-fallback="true"');
    expect(lastHtml).toContain('/fallback.html');
    expect(player.telemetry.getErrorCount()).toBe(2);

    await player.telemetry.sendHeartbeat();
    expect(sentHeartbeats[0].error_count).toBe(2);
    const renderErrors = sentEvents.filter((e) => e.kind === 'render_error');
    expect(renderErrors.length).toBe(2);

    // Manifest baru me-reset status item gagal (konten web diizinkan saat profil web-enabled + allowlist sesuai SN1-2)
    player.renderer.setContentProfile('web-enabled');
    const recoveredManifest: Manifest = {
      ...manifest,
      version: 'v-n08-2',
      policy: {
        ...manifest.policy,
        domain_allowlist: ['example.local']
      },
      items: {
        'root-pl': { id: 'root-pl', type: 'playlist', priority: 1, children: ['item-bad-1'] },
        'item-bad-1': { id: 'item-bad-1', type: 'web', url: 'https://example.local/ok', duration: 20, priority: 1 }
      }
    };
    player.renderer.setManifest(recoveredManifest);
    player.scheduler.setManifest(recoveredManifest);
    await new Promise((r) => setTimeout(r, 20));

    expect(player.scheduler.getCurrentItem()?.id).toBe('item-bad-1');
    expect(lastHtml).toContain('https://example.local/ok');
  });

  it('attachMediaFailureGuard langsung melewati elemen media yang memancarkan error atau hang > 2 dtk', async () => {
    vi.useFakeTimers();

    const { player, sentHeartbeats, sentEvents } = createPlayerHarness({
      'sha-bad': '/local/assets/corrupt.mp4',
      'sha-good': '/local/assets/valid.jpg'
    });

    const manifest = createBaseManifest({
      'root-pl': {
        id: 'root-pl',
        type: 'playlist',
        priority: 1,
        children: ['item-bad', 'item-good']
      },
      'item-bad': {
        id: 'item-bad',
        type: 'video',
        asset_id: 'asset-bad',
        duration: 30,
        priority: 1
      },
      'item-good': {
        id: 'item-good',
        type: 'image',
        asset_id: 'asset-good',
        duration: 15,
        priority: 1
      }
    });

    player.renderer.setManifest(manifest);
    player.scheduler.setManifest(manifest);
    expect(player.scheduler.getCurrentItem()?.id).toBe('item-bad');

    // Kasus 1: video memancarkan event 'error'
    const badVideo = createFakeMediaElement('VIDEO');
    const cleanupVideo = attachMediaFailureGuard(
      badVideo,
      manifest.items['item-bad'],
      (failedItem, reason) => {
        void player.reportRenderError(failedItem, reason);
      },
      { loadTimeoutMs: 2000 }
    );
    badVideo.emit('error');
    await vi.advanceTimersByTimeAsync(10);
    cleanupVideo();

    expect(player.scheduler.getCurrentItem()?.id).toBe('item-good');
    expect(player.telemetry.getErrorCount()).toBe(1);

    // Kasus 2: image hang tidak kunjung load selama 2000ms → dilewati ≤ 2 dtk dan jatuh ke fallback (null)
    const hungImg = createFakeMediaElement('IMG');
    const cleanupImg = attachMediaFailureGuard(
      hungImg,
      manifest.items['item-good'],
      (failedItem, reason) => {
        void player.reportRenderError(failedItem, reason);
      },
      { loadTimeoutMs: 2000 }
    );
    await vi.advanceTimersByTimeAsync(2000);
    cleanupImg();

    expect(player.scheduler.getCurrentItem()).toBeNull();
    expect(player.telemetry.getErrorCount()).toBe(2);

    await player.telemetry.sendHeartbeat();
    expect(sentHeartbeats[0].error_count).toBe(2);
    expect(sentEvents.filter((e) => e.kind === 'render_error')).toHaveLength(2);
  });

  it('attachMediaFailureGuard tidak memicu error bila media berhasil dimuat sebelum 2 dtk', async () => {
    vi.useFakeTimers();

    const onError = vi.fn();
    const okVideo = createFakeMediaElement('VIDEO');
    const cleanup = attachMediaFailureGuard(
      okVideo,
      { id: 'v1', type: 'video', priority: 1 },
      onError,
      { loadTimeoutMs: 2000 }
    );

    okVideo.readyState = 2;
    okVideo.emit('loadeddata');
    await vi.advanceTimersByTimeAsync(5000);
    cleanup();

    expect(onError).not.toHaveBeenCalled();
  });
});
