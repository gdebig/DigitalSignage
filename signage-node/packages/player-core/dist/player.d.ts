import type { NetAdapter, KeyStoreAdapter, StorageAdapter, DeviceInfoAdapter } from './adapters.js';
import { ClockManager } from './clock.js';
import { SignerManager } from './signer.js';
import { ConnectionManager } from './connection.js';
import { TelemetryManager } from './telemetry.js';
import { SyncEngine } from './sync.js';
import { Scheduler } from './scheduler.js';
import { CommandHandler } from './command.js';
import { LockManager } from './lock.js';
import { Renderer } from './renderer.js';
import type { ManifestItem, NodeState } from '@signage/protocol';
export interface PlayerConfig {
    serverUrl: string;
    caFingerprint?: string;
    nodeName: string;
    deviceId?: string;
    deviceToken?: string;
    commandCallbacks?: import('./command.js').CommandCallbacks;
}
export declare class PlayerCore {
    net: NetAdapter;
    keyStore: KeyStoreAdapter;
    storage: StorageAdapter;
    deviceInfo: DeviceInfoAdapter;
    config: PlayerConfig;
    clock: ClockManager;
    signer: SignerManager;
    connection: ConnectionManager;
    telemetry: TelemetryManager;
    sync: SyncEngine;
    scheduler: Scheduler;
    command: CommandHandler;
    lock: LockManager;
    renderer: Renderer;
    private state;
    constructor(net: NetAdapter, keyStore: KeyStoreAdapter, storage: StorageAdapter, deviceInfo: DeviceInfoAdapter, config: PlayerConfig);
    private onItemChangeHandler?;
    private onDeviceUnpairedHandler?;
    setOnItemChange(handler: (item: ManifestItem | null, remainingSec: number) => void): void;
    setOnDeviceUnpaired(handler: (reason: string) => void): void;
    start(): Promise<void>;
    stop(): void;
    getState(): NodeState;
}
//# sourceMappingURL=player.d.ts.map