import type { WebSocket } from 'ws';
import type { Database } from '../db/database.js';
import type { KeyService } from '../keys/service.js';
import type { ManifestService } from '../manifest/service.js';
export interface ConnectedClient {
    ws: WebSocket;
    deviceId: string;
    screenId?: string;
    authenticated: boolean;
    lastHeartbeatAt: number;
    pingTimer?: NodeJS.Timeout;
    helloTimer?: NodeJS.Timeout;
}
export declare class RealtimeService {
    private db;
    private keyService;
    private manifestService;
    private clients;
    private offlineCheckInterval?;
    constructor(db: Database, keyService: KeyService, manifestService: ManifestService);
    private startOfflineChecker;
    handleConnection(ws: WebSocket): void;
    private handleMessage;
    private getClientByWs;
    notifyManifestChanged(screenId: string, version: string): void;
    sendCommand(screenId: string, cmd: string, params?: Record<string, any>): boolean;
    private deliverPendingCommands;
    close(): void;
}
//# sourceMappingURL=service.d.ts.map