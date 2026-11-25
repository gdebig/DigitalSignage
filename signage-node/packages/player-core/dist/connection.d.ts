import { type CommandPayload } from '@signage/protocol';
import type { NetAdapter, DeviceInfoAdapter } from './adapters.js';
import type { ClockManager } from './clock.js';
import type { SignerManager } from './signer.js';
export type TransportMode = 'ws' | 'sse' | 'polling';
export interface ConnectionEvents {
    onWelcome?: (payload: any) => void;
    onManifestChanged?: (manifestVersion: string) => void;
    onCommand?: (payload: CommandPayload) => void;
    onStateChange?: (mode: TransportMode, connected: boolean) => void;
}
export declare class ConnectionManager {
    private net;
    private clock;
    private signer;
    private deviceInfo;
    private serverUrl;
    private deviceId;
    private events;
    private mode;
    private ws;
    private wsFailures;
    private backoffSec;
    private reconnectTimer;
    private periodicWsRetryTimer;
    private pollingTimer;
    private connected;
    private stopped;
    constructor(net: NetAdapter, clock: ClockManager, signer: SignerManager, deviceInfo: DeviceInfoAdapter, serverUrl: string, deviceId: string, events?: ConnectionEvents);
    start(): void;
    stop(): void;
    isConnected(): boolean;
    getMode(): TransportMode;
    private connectWs;
    private sendHello;
    private handleWsMessage;
    sendWsMessage(t: string, p: any, ackId?: string): void;
    private handleWsFailure;
    private startPollingFallback;
    private tryRestoreWs;
}
//# sourceMappingURL=connection.d.ts.map