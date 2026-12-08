import type {
  DeviceInfoAdapter,
  KeyStoreAdapter,
  StorageAdapter
} from '@signage/player-core';
import type { Capabilities } from '@signage/protocol';

export interface HostAdapterOptions {
  baseUrl?: string;
  hostToken?: string;
  fetchFn?: typeof fetch;
}

export interface LocalStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const IDENTITY_KEY = 'player_config';
const LEGACY_KEYPAIR_KEY = 'device_key_pair_jwk';

function getDefaultFetch(): typeof fetch {
  if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
    return window.fetch.bind(window);
  }
  return globalThis.fetch.bind(globalThis);
}

export function readHostShellMeta(): { isHost: boolean; hostToken: string } {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { isHost: false, hostToken: '' };
  }
  const winFlag = (window as any).__SIGNAGE_SHELL__ === 'host';
  const shellMeta = document.querySelector('meta[name="signage-shell"]')?.getAttribute('content') || '';
  const tokenMeta = document.querySelector('meta[name="signage-host-token"]')?.getAttribute('content') || '';
  const isHost = winFlag || shellMeta === 'host';
  if (isHost) {
    (window as any).__SIGNAGE_SHELL__ = 'host';
  }
  return { isHost, hostToken: tokenMeta };
}

/**
 * N1-1: Mendeteksi apakah halaman dijalankan oleh `apps/host` melalui meta/window flag atau `GET /__health`.
 */
export async function detectHostShell(
  options: { baseUrl?: string; fetchFn?: typeof fetch } = {}
): Promise<{ isHost: boolean; hostToken: string }> {
  const meta = readHostShellMeta();
  if (meta.isHost) {
    return meta;
  }

  const fetchFn = options.fetchFn ?? getDefaultFetch();
  const baseUrl = (options.baseUrl || '').replace(/\/+$/, '');
  try {
    const res = await fetchFn(`${baseUrl}/__health`, { method: 'GET' });
    if (res.ok) {
      const body = await res.json();
      if (body && body.ok === true && body.shell === 'host') {
        if (typeof window !== 'undefined') {
          (window as any).__SIGNAGE_SHELL__ = 'host';
        }
        return { isHost: true, hostToken: meta.hostToken };
      }
    }
  } catch {
    // bukan mode host
  }
  return { isHost: false, hostToken: '' };
}

function buildHostHeaders(hostToken: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (hostToken) {
    headers['X-Signage-Host'] = hostToken;
  }
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  return headers;
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * N1-1 / DEC-007 / ND-06: Kunci privat tetap di host (`keys/device.key`, 0600);
 * halaman hanya meminta kunci publik dan tanda tangan IEEE P1363 via `POST /__sign`.
 */
export class HostKeyStoreAdapter implements KeyStoreAdapter {
  private readonly baseUrl: string;
  private readonly hostToken: string;
  private readonly fetchFn: typeof fetch;
  private cachedPubJwk: JsonWebKey | null = null;

  constructor(options: HostAdapterOptions = {}) {
    const meta = readHostShellMeta();
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.hostToken = options.hostToken ?? meta.hostToken;
    this.fetchFn = options.fetchFn ?? getDefaultFetch();
  }

  async init(): Promise<void> {
    await this.getPublicKeyJwk();
  }

  async getPublicKeyJwk(): Promise<JsonWebKey> {
    if (this.cachedPubJwk) {
      return this.cachedPubJwk;
    }
    const res = await this.fetchFn(`${this.baseUrl}/__state/pubkey`, {
      method: 'GET',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host /__state/pubkey gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    this.cachedPubJwk = data.jwk as JsonWebKey;
    return this.cachedPubJwk;
  }

  async signP1363(data: string | Uint8Array): Promise<string> {
    const body =
      typeof data === 'string'
        ? JSON.stringify({ data })
        : JSON.stringify({ data_base64: uint8ToBase64(data) });

    const res = await this.fetchFn(`${this.baseUrl}/__sign`, {
      method: 'POST',
      headers: buildHostHeaders(this.hostToken, 'application/json'),
      body
    });
    if (!res.ok) {
      throw new Error(`Host /__sign gagal (HTTP ${res.status})`);
    }
    const json = await res.json();
    return String(json.sig);
  }

  async clearKeys(): Promise<void> {
    this.cachedPubJwk = null;
    const res = await this.fetchFn(`${this.baseUrl}/__state/keys`, {
      method: 'DELETE',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host DELETE /__state/keys gagal (HTTP ${res.status})`);
    }
  }
}

/**
 * N1-1: Menyimpan `player_config` di `/__state/identity` (atomik + .bak) dan state lain di `/__state/kv/:key`.
 * Bagian media akan dipindahkan penuh ke `/__media/*` pada N1-2.
 */
export class HostStorageAdapter implements StorageAdapter {
  private readonly baseUrl: string;
  private readonly hostToken: string;
  private readonly fetchFn: typeof fetch;
  private assetBlobs = new Map<string, string>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(options: HostAdapterOptions = {}) {
    const meta = readHostShellMeta();
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.hostToken = options.hostToken ?? meta.hostToken;
    this.fetchFn = options.fetchFn ?? getDefaultFetch();
  }

  async getItem(key: string): Promise<string | null> {
    if (key === IDENTITY_KEY) {
      const res = await this.fetchFn(`${this.baseUrl}/__state/identity`, {
        method: 'GET',
        headers: buildHostHeaders(this.hostToken)
      });
      if (!res.ok) {
        throw new Error(`Host GET /__state/identity gagal (HTTP ${res.status})`);
      }
      const data = await res.json();
      if (!data || data.identity === null || data.identity === undefined) {
        return null;
      }
      return typeof data.identity === 'string' ? data.identity : JSON.stringify(data.identity);
    }

    const res = await this.fetchFn(`${this.baseUrl}/__state/kv/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host GET /__state/kv/${key} gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    return typeof data?.value === 'string' ? data.value : null;
  }

  async setItem(key: string, value: string): Promise<void> {
    if (key === IDENTITY_KEY) {
      let parsed: unknown = value;
      try {
        parsed = JSON.parse(value);
      } catch {
        parsed = { raw: value };
      }
      const res = await this.fetchFn(`${this.baseUrl}/__state/identity`, {
        method: 'PUT',
        headers: buildHostHeaders(this.hostToken, 'application/json'),
        body: JSON.stringify({ identity: parsed })
      });
      if (!res.ok) {
        throw new Error(`Host PUT /__state/identity gagal (HTTP ${res.status})`);
      }
      return;
    }

    const res = await this.fetchFn(`${this.baseUrl}/__state/kv/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: buildHostHeaders(this.hostToken, 'application/json'),
      body: JSON.stringify({ value })
    });
    if (!res.ok) {
      throw new Error(`Host PUT /__state/kv/${key} gagal (HTTP ${res.status})`);
    }
  }

  async removeItem(key: string): Promise<void> {
    const url =
      key === IDENTITY_KEY
        ? `${this.baseUrl}/__state/identity`
        : `${this.baseUrl}/__state/kv/${encodeURIComponent(key)}`;
    const res = await this.fetchFn(url, {
      method: 'DELETE',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host DELETE ${url} gagal (HTTP ${res.status})`);
    }
  }

  private initDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof window === 'undefined' || !window.indexedDB) {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }
    this.dbPromise = new Promise((resolve) => {
      try {
        const req = window.indexedDB.open('SignageAssetsDB', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('assets')) {
            db.createObjectStore('assets', { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async saveAsset(key: string, data: Uint8Array, mime?: string): Promise<string> {
    const blobType = mime || (key.endsWith('.png') ? 'image/png' : 'video/mp4');
    const blob = new Blob([data as any], { type: blobType });
    const url = URL.createObjectURL(blob);
    this.assetBlobs.set(key, url);

    const db = await this.initDb();
    if (db) {
      try {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').put({ key, blob, mime: blobType });
      } catch {}
    }
    return url;
  }

  async getAssetUri(key: string): Promise<string | null> {
    if (this.assetBlobs.has(key)) return this.assetBlobs.get(key)!;
    const db = await this.initDb();
    if (db) {
      try {
        return new Promise((resolve) => {
          const tx = db.transaction('assets', 'readonly');
          const req = tx.objectStore('assets').get(key);
          req.onsuccess = () => {
            if (req.result?.blob) {
              const url = URL.createObjectURL(req.result.blob);
              this.assetBlobs.set(key, url);
              resolve(url);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        });
      } catch {
        return null;
      }
    }
    return null;
  }

  async hasAsset(key: string): Promise<boolean> {
    if (this.assetBlobs.has(key)) return true;
    return (await this.getAssetUri(key)) !== null;
  }

  async listAssets(): Promise<string[]> {
    const keys = new Set(this.assetBlobs.keys());
    const db = await this.initDb();
    if (db) {
      try {
        const idbKeys: string[] = await new Promise((resolve) => {
          const tx = db.transaction('assets', 'readonly');
          const req = tx.objectStore('assets').getAllKeys();
          req.onsuccess = () => resolve((req.result as string[]) || []);
          req.onerror = () => resolve([]);
        });
        for (const k of idbKeys) keys.add(k);
      } catch {}
    }
    return Array.from(keys);
  }

  async deleteAsset(key: string): Promise<void> {
    const url = this.assetBlobs.get(key);
    if (url) {
      URL.revokeObjectURL(url);
      this.assetBlobs.delete(key);
    }
    const db = await this.initDb();
    if (db) {
      try {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').delete(key);
      } catch {}
    }
  }
}

export class HostDeviceInfoAdapter implements DeviceInfoAdapter {
  getCapabilities(): Capabilities {
    const width = typeof window !== 'undefined' ? window.innerWidth : 1920;
    const height = typeof window !== 'undefined' ? window.innerHeight : 1080;
    const wakeLock = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
    return {
      codecs: ['h264'],
      max_resolution: [width, height],
      audio_out: 'hdmi',
      hls: true,
      webrtc: false,
      service_worker: false,
      wake_lock: wakeLock,
      mediacaps: { h264_1080: 'smooth' }
    };
  }

  getPlatform(): string {
    return typeof navigator !== 'undefined' && navigator.platform ? navigator.platform : 'linux-host';
  }

  getMode(): string {
    return 'host';
  }

  getAppVersion(): string {
    return '1.0.0-host';
  }

  async getFreeBytes(): Promise<number> {
    return 1000000000;
  }

  async getCpuUsage(): Promise<number> {
    return 5;
  }

  async getMemoryUsage(): Promise<number> {
    return 15;
  }
}

/**
 * N1-1 / SEC-T33: Migrasi satu kali dari `localStorage` ke host.
 * Bila `localStorage` berisi identitas lama (`player_config`) dan host kosong -> unggah ke host sekali.
 * Selalu bersihkan `player_config` dan `device_key_pair_jwk` dari `localStorage` agar tidak ada kunci privat/rahasia tertinggal di browser.
 */
export async function migrateLegacyLocalStorageToHost(
  storage: StorageAdapter,
  localStorageLike: LocalStorageLike | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): Promise<boolean> {
  if (!localStorageLike) return false;

  let migrated = false;
  const legacyConfig = localStorageLike.getItem(IDENTITY_KEY);
  const existingHostIdentity = await storage.getItem(IDENTITY_KEY);

  if (legacyConfig && !existingHostIdentity) {
    await storage.setItem(IDENTITY_KEY, legacyConfig);
    migrated = true;
  }

  // SEC-T33 / ND-06: pastikan tidak ada identitas maupun kunci privat tertinggal di localStorage saat mode host
  if (legacyConfig !== null) {
    localStorageLike.removeItem(IDENTITY_KEY);
  }
  if (localStorageLike.getItem(LEGACY_KEYPAIR_KEY) !== null) {
    localStorageLike.removeItem(LEGACY_KEYPAIR_KEY);
  }

  return migrated;
}
