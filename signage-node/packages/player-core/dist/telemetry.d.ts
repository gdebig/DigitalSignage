import { type NodeState } from '@signage/protocol';
import type { NetAdapter, DeviceInfoAdapter, StorageAdapter } from './adapters.js';
import type { ConnectionManager } from './connection.js';
import type { SignerManager } from './signer.js';
export declare class TelemetryManager {
    private net;
    private storage;
    private connection;
    private signer;
    private deviceInfo;
    private serverUrl;
    private heartbeatTimer?;
    private eventQueue;
    private state;
    private currentManifestVersion;
    private nowPlayingItem;
    private startTime;
    constructor(net: NetAdapter, storage: StorageAdapter, connection: ConnectionManager, signer: SignerManager, deviceInfo: DeviceInfoAdapter, serverUrl: string);
    init(): Promise<void>;
    setState(state: NodeState): void;
    setNowPlaying(itemId: string | null, manifestVersion: string): void;
    recordEvent(kind: any, detail?: Record<string, any>): Promise<void>;
    private persistQueue;
    private scheduleNextHeartbeat;
    sendHeartbeat(): Promise<void>;
    private flushQueue;
    stop(): void;
}
//# sourceMappingURL=telemetry.d.ts.map