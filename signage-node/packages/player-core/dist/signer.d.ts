import { type Manifest, type SigningKeyInfo } from '@signage/protocol';
import type { KeyStoreAdapter } from './adapters.js';
import type { ClockManager } from './clock.js';
export declare class SignerManager {
    private keyStore;
    private clock;
    private deviceId;
    private deviceToken;
    private serverKeys;
    constructor(keyStore: KeyStoreAdapter, clock: ClockManager, deviceId: string, deviceToken: string);
    setServerSigningKeys(keys: SigningKeyInfo[]): void;
    buildSignedRestHeaders(method: string, path: string, body?: string | Uint8Array): Promise<Record<string, string>>;
    verifyServerManifest(manifest: Manifest): boolean;
    verifyServerCommand(cmdWithSig: Record<string, any>): boolean;
}
//# sourceMappingURL=signer.d.ts.map