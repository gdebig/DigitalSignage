import type { Capabilities, DisplayPowerActual } from '@signage/protocol';

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  json: () => Promise<any>;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface NetAdapter {
  fetch: (url: string, init?: RequestInit) => Promise<HttpResponse>;
  createWebSocket: (url: string, protocols?: string | string[]) => any;
}

export interface KeyStoreAdapter {
  getPublicKeyJwk: () => Promise<JsonWebKey>;
  signP1363: (data: string | Uint8Array) => Promise<string>;
}

export interface StorageAdapter {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
  saveAsset: (sha256: string, data: Uint8Array, mime?: string) => Promise<string>; // returns local path/uri
  getAssetUri: (sha256: string) => Promise<string | null>;
  hasAsset: (sha256: string) => Promise<boolean>;
  listAssets: () => Promise<string[]>;
  deleteAsset: (sha256: string) => Promise<void>;
  // N1-2 / N1-3: Metode opsional untuk penyimpanan media resumable di host (/__media/*)
  getPartialAssetOffset?: (sha256: string) => Promise<number>;
  appendAssetChunk?: (sha256: string, offset: number, chunk: Uint8Array) => Promise<number>;
  commitAsset?: (sha256: string, size: number, mime?: string) => Promise<string>;
  // N1-7: Metode opsional antrean event persisten JSONL di host (/__events)
  enqueueEvent?: (item: { id: string; payload: { kind: string; detail: Record<string, any> }; ts: number }) => Promise<void>;
  listQueuedEvents?: () => Promise<Array<{ id: string; payload: { kind: string; detail: Record<string, any> }; ts: number }>>;
  ackQueuedEvents?: (ids: string[]) => Promise<void>;
}

export interface DeviceInfoAdapter {
  getCapabilities: () => Capabilities;
  getPlatform: () => string;
  getMode: () => string;
  getAppVersion: () => string;
  getFreeBytes: () => Promise<number>;
  getCpuUsage: () => Promise<number>;
  getMemoryUsage: () => Promise<number>;
  // N1-7: Telemetri suhu, uptime OS, dan tangkapan layar nyata di host
  getTemperatureC?: () => Promise<number | null>;
  getSystemUptimeSeconds?: () => Promise<number>;
  captureScreenshot?: () => Promise<string | null>;
}

/**
 * N2-3 / AN-24 / DEC-001:
 * Adaptor daya layar HDMI-CEC (`cec-ctl` / `cec-client`).
 */
export interface DisplayPowerAdapter {
  setPower: (state: 'on' | 'standby') => Promise<void>;
  getActualState: () => Promise<DisplayPowerActual>;
}
