import type { Capabilities } from '@signage/protocol';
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
    saveAsset: (sha256: string, data: Uint8Array, mime?: string) => Promise<string>;
    getAssetUri: (sha256: string) => Promise<string | null>;
    hasAsset: (sha256: string) => Promise<boolean>;
    listAssets: () => Promise<string[]>;
    deleteAsset: (sha256: string) => Promise<void>;
}
export interface DeviceInfoAdapter {
    getCapabilities: () => Capabilities;
    getPlatform: () => string;
    getMode: () => string;
    getAppVersion: () => string;
    getFreeBytes: () => Promise<number>;
    getCpuUsage: () => Promise<number>;
    getMemoryUsage: () => Promise<number>;
}
//# sourceMappingURL=adapters.d.ts.map