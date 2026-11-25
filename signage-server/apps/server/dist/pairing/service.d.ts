import type { Database } from '../db/database.js';
import type { KeyService } from '../keys/service.js';
import type { PairingRegisterRequest, PairingRegisterResponse, PairingStatusResponse } from '@signage/protocol';
export declare class PairingService {
    private db;
    private keyService;
    constructor(db: Database, keyService: KeyService);
    register(req: PairingRegisterRequest): PairingRegisterResponse;
    pollPairing(deviceId: string, pollToken: string): Promise<PairingStatusResponse>;
    pairWithCodeOrToken(screenId: string, codeOrToken: string): {
        success: boolean;
        error?: string;
    };
    revokeDevice(deviceId: string): boolean;
}
//# sourceMappingURL=service.d.ts.map