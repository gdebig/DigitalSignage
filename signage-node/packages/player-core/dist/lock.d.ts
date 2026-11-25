import { type PinVerifier } from '@signage/protocol';
import type { TelemetryManager } from './telemetry.js';
export declare function derivePbkdf2Sha256(pin: string, saltBytes: Uint8Array, iterations: number): Promise<Uint8Array>;
export declare class LockManager {
    private telemetry;
    private pinVerifier;
    private failedAttempts;
    private lockedUntilMs;
    private currentLockoutMinutes;
    constructor(telemetry: TelemetryManager);
    setPinVerifier(verifier: PinVerifier | null): void;
    isLockedOut(): boolean;
    getLockoutRemainingSeconds(): number;
    static createVerifier(pin: string): Promise<PinVerifier>;
    verifyPin(pinInput: string): Promise<boolean>;
}
//# sourceMappingURL=lock.d.ts.map