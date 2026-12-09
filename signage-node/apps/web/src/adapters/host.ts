import type {
  DeviceInfoAdapter,
  KeyStoreAdapter,
  NetAdapter,
  ProvisioningPayload,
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
const ACTIVE_MANIFEST_KEY = 'active_manifest';
const PREV_MANIFEST_KEY = 'active_manifest_prev';

function getDefaultFetch(): typeof fetch {
  if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
    return window.fetch.bind(window);
  }
  return globalThis.fetch.bind(globalThis);
}

export function readHostShellMeta(): { isHost: boolean; hostToken: string; secureConnection: boolean } {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { isHost: false, hostToken: '', secureConnection: false };
  }
  const winFlag = (window as any).__SIGNAGE_SHELL__ === 'host';
  const shellMeta = document.querySelector('meta[name="signage-shell"]')?.getAttribute('content') || '';
  const tokenMeta = document.querySelector('meta[name="signage-host-token"]')?.getAttribute('content') || '';
  const secMeta = document.querySelector('meta[name="signage-secure-connection"]')?.getAttribute('content') || '0';
  const isHost = winFlag || shellMeta === 'host';
  if (isHost) {
    (window as any).__SIGNAGE_SHELL__ = 'host';
  }
  return { isHost, hostToken: tokenMeta, secureConnection: secMeta === '1' };
}

/**
 * N1-1: Mendeteksi apakah halaman dijalankan oleh `apps/host` melalui meta/window flag atau `GET /__health`.
 */
export async function detectHostShell(
  options: { baseUrl?: string; fetchFn?: typeof fetch } = {}
): Promise<{ isHost: boolean; hostToken: string; secureConnection: boolean }> {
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
        return { isHost: true, hostToken: meta.hostToken, secureConnection: body.secure_connection === true };
      }
    }
  } catch {
    // bukan mode host
  }
  return { isHost: false, hostToken: '', secureConnection: false };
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
 * N1-1 & N1-2: Menyimpan `player_config` di `/__state/identity`, state lain di `/__state/kv/:key`,
 * dan seluruh media secara persisten + streaming di `/__media/*`.
 */
export class HostStorageAdapter implements StorageAdapter {
  private readonly baseUrl: string;
  private readonly hostToken: string;
  private readonly fetchFn: typeof fetch;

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

    if (key === ACTIVE_MANIFEST_KEY || key === PREV_MANIFEST_KEY) {
      const slot = key === ACTIVE_MANIFEST_KEY ? 'active' : 'prev';
      const res = await this.fetchFn(`${this.baseUrl}/__state/manifests/${slot}`, {
        method: 'GET',
        headers: buildHostHeaders(this.hostToken)
      });
      if (!res.ok) {
        throw new Error(`Host GET /__state/manifests/${slot} gagal (HTTP ${res.status})`);
      }
      const data = await res.json();
      if (!data || data.manifest === null || data.manifest === undefined) {
        return null;
      }
      return typeof data.manifest === 'string' ? data.manifest : JSON.stringify(data.manifest);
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

    if (key === ACTIVE_MANIFEST_KEY || key === PREV_MANIFEST_KEY) {
      const slot = key === ACTIVE_MANIFEST_KEY ? 'active' : 'prev';
      const parsed = JSON.parse(value);
      const res = await this.fetchFn(`${this.baseUrl}/__state/manifests/${slot}`, {
        method: 'PUT',
        headers: buildHostHeaders(this.hostToken, 'application/json'),
        body: JSON.stringify({ manifest: parsed })
      });
      if (!res.ok) {
        throw new Error(`Host PUT /__state/manifests/${slot} gagal (HTTP ${res.status})`);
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
        : key === ACTIVE_MANIFEST_KEY
          ? `${this.baseUrl}/__state/manifests/active`
          : key === PREV_MANIFEST_KEY
            ? `${this.baseUrl}/__state/manifests/prev`
            : `${this.baseUrl}/__state/kv/${encodeURIComponent(key)}`;
    const res = await this.fetchFn(url, {
      method: 'DELETE',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host DELETE ${url} gagal (HTTP ${res.status})`);
    }
  }

  // ---- N1-2 / N1-3: Penyimpanan Media Berbasis Host (/__media/*) ----

  async getPartialAssetOffset(sha256: string): Promise<number> {
    const res = await this.fetchFn(`${this.baseUrl}/__media/${encodeURIComponent(sha256)}/offset`, {
      method: 'GET',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host GET /__media/${sha256}/offset gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    return typeof data?.offset === 'number' ? data.offset : 0;
  }

  async appendAssetChunk(sha256: string, offset: number, chunk: Uint8Array): Promise<number> {
    const res = await this.fetchFn(
      `${this.baseUrl}/__media/${encodeURIComponent(sha256)}.part?offset=${offset}`,
      {
        method: 'PUT',
        headers: buildHostHeaders(this.hostToken, 'application/octet-stream'),
        body: chunk as any
      }
    );
    if (!res.ok) {
      throw new Error(`Host PUT /__media/${sha256}.part gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    return typeof data?.offset === 'number' ? data.offset : offset + chunk.byteLength;
  }

  async commitAsset(sha256: string, size: number, mime?: string): Promise<string> {
    const res = await this.fetchFn(`${this.baseUrl}/__media/${encodeURIComponent(sha256)}/commit`, {
      method: 'POST',
      headers: buildHostHeaders(this.hostToken, 'application/json'),
      body: JSON.stringify({ size, sha256, mime })
    });
    if (!res.ok) {
      throw new Error(`Host POST /__media/${sha256}/commit gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    return typeof data?.uri === 'string' ? data.uri : `/__media/${sha256}`;
  }

  async saveAsset(sha256: string, data: Uint8Array, mime?: string): Promise<string> {
    if (await this.hasAsset(sha256)) {
      return `/__media/${sha256}`;
    }
    const existingOffset = await this.getPartialAssetOffset(sha256);
    if (existingOffset > 0) {
      await this.deleteAsset(sha256);
    }
    await this.appendAssetChunk(sha256, 0, data);
    return await this.commitAsset(sha256, data.byteLength, mime);
  }

  async getAssetUri(sha256: string): Promise<string | null> {
    const exists = await this.hasAsset(sha256);
    return exists ? `/__media/${sha256}` : null;
  }

  async hasAsset(sha256: string): Promise<boolean> {
    const res = await this.fetchFn(`${this.baseUrl}/__media/${encodeURIComponent(sha256)}`, {
      method: 'HEAD',
      headers: buildHostHeaders(this.hostToken)
    });
    return res.status === 200;
  }

  async listAssets(): Promise<string[]> {
    const res = await this.fetchFn(`${this.baseUrl}/__media`, {
      method: 'GET',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host GET /__media gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    return Array.isArray(data?.assets) ? data.assets.map(String) : [];
  }

  async deleteAsset(sha256: string): Promise<void> {
    const res = await this.fetchFn(`${this.baseUrl}/__media/${encodeURIComponent(sha256)}`, {
      method: 'DELETE',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host DELETE /__media/${sha256} gagal (HTTP ${res.status})`);
    }
  }

  // ---- N1-7: Antrean event persisten JSONL di host (`events/queue.jsonl`) ----

  async enqueueEvent(item: {
    id: string;
    payload: { kind: string; detail: Record<string, any> };
    ts: number;
  }): Promise<void> {
    const res = await this.fetchFn(`${this.baseUrl}/__events`, {
      method: 'POST',
      headers: buildHostHeaders(this.hostToken, 'application/json'),
      body: JSON.stringify({ event: item })
    });
    if (!res.ok) {
      throw new Error(`Host POST /__events gagal (HTTP ${res.status})`);
    }
  }

  async listQueuedEvents(): Promise<
    Array<{ id: string; payload: { kind: string; detail: Record<string, any> }; ts: number }>
  > {
    const res = await this.fetchFn(`${this.baseUrl}/__events`, {
      method: 'GET',
      headers: buildHostHeaders(this.hostToken)
    });
    if (!res.ok) {
      throw new Error(`Host GET /__events gagal (HTTP ${res.status})`);
    }
    const data = await res.json();
    return Array.isArray(data?.events) ? data.events : [];
  }

  async ackQueuedEvents(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const res = await this.fetchFn(`${this.baseUrl}/__events/ack`, {
      method: 'POST',
      headers: buildHostHeaders(this.hostToken, 'application/json'),
      body: JSON.stringify({ ids })
    });
    if (!res.ok) {
      throw new Error(`Host POST /__events/ack gagal (HTTP ${res.status})`);
    }
  }
}

interface HostSysInfo {
  free_bytes: number;
  total_bytes: number;
  cpu: number;
  mem: number;
  temp_c: number | null;
  uptime_s: number;
}

export class HostDeviceInfoAdapter implements DeviceInfoAdapter {
  private readonly baseUrl: string;
  private readonly hostToken: string;
  private readonly fetchFn: typeof fetch;
  private cachedSysInfo: { at: number; data: HostSysInfo } | null = null;

  constructor(options: HostAdapterOptions = {}) {
    const meta = readHostShellMeta();
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.hostToken = options.hostToken ?? meta.hostToken;
    this.fetchFn = options.fetchFn ?? getDefaultFetch();
  }

  private async fetchSysInfo(): Promise<HostSysInfo | null> {
    const now = Date.now();
    if (this.cachedSysInfo && now - this.cachedSysInfo.at < 2000) {
      return this.cachedSysInfo.data;
    }
    try {
      const res = await this.fetchFn(`${this.baseUrl}/__sysinfo`, {
        method: 'GET',
        headers: buildHostHeaders(this.hostToken)
      });
      if (!res.ok) return null;
      const data = (await res.json()) as HostSysInfo;
      this.cachedSysInfo = { at: now, data };
      return data;
    } catch {
      return null;
    }
  }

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
    const info = await this.fetchSysInfo();
    return info ? info.free_bytes : 0;
  }

  async getCpuUsage(): Promise<number> {
    const info = await this.fetchSysInfo();
    return info ? info.cpu : 0;
  }

  async getMemoryUsage(): Promise<number> {
    const info = await this.fetchSysInfo();
    return info ? info.mem : 0;
  }

  async getTemperatureC(): Promise<number | null> {
    const info = await this.fetchSysInfo();
    return info ? info.temp_c : null;
  }

  async getSystemUptimeSeconds(): Promise<number> {
    const info = await this.fetchSysInfo();
    return info ? info.uptime_s : 0;
  }

  async captureScreenshot(): Promise<string | null> {
    try {
      const res = await this.fetchFn(`${this.baseUrl}/__screenshot`, {
        method: 'POST',
        headers: buildHostHeaders(this.hostToken, 'application/json'),
        body: '{}'
      });
      if (!res.ok) return null;
      const data = await res.json();
      return typeof data?.data_url === 'string' ? data.data_url : null;
    } catch {
      return null;
    }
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

/**
 * N1-6: Mengirim denyut `POST /__alive` ke host lokal tiap 10 detik agar `sd_notify WATCHDOG=1`
 * tetap diperpanjang selama halaman renderer responsif. Mengembalikan fungsi `stop()`.
 */
export function startHostAliveHeartbeat(
  options: HostAdapterOptions & { intervalMs?: number } = {}
): () => void {
  const meta = readHostShellMeta();
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const hostToken = options.hostToken ?? meta.hostToken;
  const fetchFn = options.fetchFn ?? getDefaultFetch();
  const intervalMs = options.intervalMs ?? 10_000;

  let stopped = false;

  const beat = () => {
    if (stopped) return;
    void fetchFn(`${baseUrl}/__alive`, {
      method: 'POST',
      headers: buildHostHeaders(hostToken, 'application/json'),
      body: JSON.stringify({ ts: Date.now() })
    }).catch(() => {});
  };

  beat();
  const timer = setInterval(beat, intervalMs);
  if (typeof (timer as any).unref === 'function') {
    (timer as any).unref();
  }

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/**
 * N1-10 / DEC-004 / AGENTS #5 / SEC-T35:
 * Adaptor jaringan yang mengarahkan seluruh REST & WebSocket melalui gateway host lokal
 * (`/__net/fetch` & `/__net/ws`) dengan verifikasi TLS pinned CA (`ca_fingerprint`),
 * sehingga halaman renderer bekerja penuh di bawah CSP `connect-src 'self'`.
 */
export class HostNetAdapter implements NetAdapter {
  private readonly baseUrl: string;
  private readonly hostToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly webSocketCtor?: new (url: string, protocols?: string | string[]) => any;
  private caFingerprint: string;

  constructor(
    options: HostAdapterOptions & {
      caFingerprint?: string;
      webSocketCtor?: new (url: string, protocols?: string | string[]) => any;
    } = {}
  ) {
    const meta = readHostShellMeta();
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.hostToken = options.hostToken ?? meta.hostToken;
    this.fetchFn = options.fetchFn ?? getDefaultFetch();
    this.caFingerprint = options.caFingerprint ?? '';
    this.webSocketCtor = options.webSocketCtor;
  }

  setCaFingerprint(fp: string): void {
    this.caFingerprint = String(fp || '').trim();
  }

  async fetch(url: string, init?: RequestInit) {
    const method = (init?.method || 'GET').toUpperCase();
    const proxyHeaders: Record<string, string> = {
      ...buildHostHeaders(this.hostToken),
      'X-Signage-Target-Url': url,
      'X-Signage-Target-Method': method
    };

    const normalizedHeaders: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          normalizedHeaders[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          normalizedHeaders[k] = v;
        }
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          if (v !== undefined) normalizedHeaders[k] = String(v);
        }
      }
    }

    if (Object.keys(normalizedHeaders).length > 0) {
      proxyHeaders['X-Signage-Target-Headers'] = JSON.stringify(normalizedHeaders);
    }
    if (this.caFingerprint) {
      proxyHeaders['X-Signage-Ca-Fingerprint'] = this.caFingerprint;
    }

    const res = await this.fetchFn(`${this.baseUrl}/__net/fetch`, {
      method: 'POST',
      headers: proxyHeaders,
      body: method === 'GET' || method === 'HEAD' ? undefined : ((init?.body ?? undefined) as any)
    });

    if (res.headers.get('x-signage-proxy-error') === '1') {
      let errMsg = `Host net proxy error (HTTP ${res.status})`;
      try {
        const errBody = await res.json();
        if (errBody?.error) errMsg = String(errBody.error);
      } catch {
        // ignore parse failure
      }
      throw new Error(errMsg);
    }

    const headersMap: Record<string, string> = {};
    res.headers.forEach((val, key) => {
      headersMap[key.toLowerCase()] = val;
    });

    return {
      ok: res.ok,
      status: res.status,
      headers: headersMap,
      json: () => res.json(),
      text: () => res.text(),
      arrayBuffer: () => res.arrayBuffer()
    };
  }

  createWebSocket(url: string, protocols?: string | string[]) {
    const originBase =
      this.baseUrl ||
      (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://127.0.0.1:5174');
    const wsOrigin = originBase.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const params = new URLSearchParams({
      target: url,
      token: this.hostToken
    });
    if (this.caFingerprint) {
      params.set('ca_fingerprint', this.caFingerprint);
    }
    const proxyWsUrl = `${wsOrigin}/__net/ws?${params.toString()}`;
    const WsCtor =
      this.webSocketCtor ??
      (typeof window !== 'undefined' && typeof window.WebSocket === 'function'
        ? window.WebSocket
        : (globalThis as any).WebSocket);
    if (!WsCtor) {
      throw new Error('WebSocket constructor tidak tersedia');
    }
    return protocols ? new WsCtor(proxyWsUrl, protocols) : new WsCtor(proxyWsUrl);
  }
}

/**
 * N1-8: Mengambil konfigurasi provisioning (berkas boot/partisi data/env + mDNS _signage._tcp) dari host lokal.
 */
export async function fetchHostProvisioning(
  options: HostAdapterOptions = {}
): Promise<ProvisioningPayload | null> {
  const meta = readHostShellMeta();
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const hostToken = options.hostToken ?? meta.hostToken;
  const fetchFn = options.fetchFn ?? getDefaultFetch();

  try {
    const res = await fetchFn(`${baseUrl}/__provisioning`, {
      method: 'GET',
      headers: buildHostHeaders(hostToken)
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.ok === true && data.provisioning && typeof data.provisioning === 'object') {
      return data.provisioning as ProvisioningPayload;
    }
  } catch {
    // abaikan
  }
  return null;
}
