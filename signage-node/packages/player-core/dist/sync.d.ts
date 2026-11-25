import { type Manifest } from '@signage/protocol';
import type { NetAdapter, StorageAdapter } from './adapters.js';
import type { SignerManager } from './signer.js';
import type { TelemetryManager } from './telemetry.js';
export interface SyncEvents {
    onManifestActivated?: (manifest: Manifest) => void;
    onSyncError?: (error: Error) => void;
    onDeviceUnpaired?: (reason: string) => void;
}
export declare class SyncEngine {
    private net;
    private storage;
    private signer;
    private telemetry;
    private serverUrl;
    private events;
    private activeManifest;
    private currentEtag;
    private downloading;
    constructor(net: NetAdapter, storage: StorageAdapter, signer: SignerManager, telemetry: TelemetryManager, serverUrl: string, events?: SyncEvents);
    init(): Promise<void>;
    getActiveManifest(): Manifest | null;
    syncManifest(): Promise<boolean>;
    private ensureAssetsDownloaded;
    private downloadAsset;
    private runAssetGarbageCollection;
}
//# sourceMappingURL=sync.d.ts.map