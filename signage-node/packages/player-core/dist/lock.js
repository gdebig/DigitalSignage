import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { PIN_MIN_DIGITS, PIN_MAX_FAILED_ATTEMPTS, PIN_LOCKOUT_INITIAL_MINUTES, PIN_PBKDF2_ITERATIONS, base64UrlEncode, base64UrlDecode } from '@signage/protocol';
export async function derivePbkdf2Sha256(pin, saltBytes, iterations) {
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) {
        try {
            const enc = new TextEncoder();
            const keyMaterial = await globalThis.crypto.subtle.importKey('raw', enc.encode(pin), { name: 'PBKDF2' }, false, ['deriveBits']);
            const derived = await globalThis.crypto.subtle.deriveBits({
                name: 'PBKDF2',
                salt: saltBytes,
                iterations,
                hash: 'SHA-256'
            }, keyMaterial, 256);
            return new Uint8Array(derived);
        }
        catch (e) {
            console.warn('WebCrypto deriveBits failed, falling back to noble PBKDF2:', e);
        }
    }
    // Pure-JS fallback for non-secure contexts (LAN HTTP) and environments where crypto.subtle is unavailable
    return pbkdf2(sha256, pin, saltBytes, { c: iterations, dkLen: 32 });
}
export class LockManager {
    telemetry;
    pinVerifier = null;
    failedAttempts = 0;
    lockedUntilMs = 0;
    currentLockoutMinutes = PIN_LOCKOUT_INITIAL_MINUTES;
    constructor(telemetry) {
        this.telemetry = telemetry;
    }
    setPinVerifier(verifier) {
        this.pinVerifier = verifier;
    }
    isLockedOut() {
        return Date.now() < this.lockedUntilMs;
    }
    getLockoutRemainingSeconds() {
        if (!this.isLockedOut())
            return 0;
        return Math.ceil((this.lockedUntilMs - Date.now()) / 1000);
    }
    static async createVerifier(pin) {
        if (pin.length < PIN_MIN_DIGITS) {
            throw new Error(`PIN must be at least ${PIN_MIN_DIGITS} digits`);
        }
        const saltBytes = new Uint8Array(16);
        if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
            globalThis.crypto.getRandomValues(saltBytes);
        }
        else {
            for (let i = 0; i < 16; i++)
                saltBytes[i] = Math.floor(Math.random() * 256);
        }
        const salt = base64UrlEncode(saltBytes);
        const derived = await derivePbkdf2Sha256(pin, saltBytes, PIN_PBKDF2_ITERATIONS);
        const hash = base64UrlEncode(derived);
        return {
            alg: 'pbkdf2-sha256',
            iter: PIN_PBKDF2_ITERATIONS,
            salt,
            hash
        };
    }
    async verifyPin(pinInput) {
        if (this.isLockedOut()) {
            return false;
        }
        if (!this.pinVerifier) {
            return true;
        }
        const saltBytes = base64UrlDecode(this.pinVerifier.salt);
        const derived = await derivePbkdf2Sha256(pinInput, saltBytes, this.pinVerifier.iter);
        const hash = base64UrlEncode(derived);
        if (hash === this.pinVerifier.hash) {
            // Success: reset failed attempts
            this.failedAttempts = 0;
            this.currentLockoutMinutes = PIN_LOCKOUT_INITIAL_MINUTES;
            return true;
        }
        // Failure: increment failed attempts
        this.failedAttempts++;
        await this.telemetry.recordEvent('pin_fail', { attempts: this.failedAttempts });
        if (this.failedAttempts >= PIN_MAX_FAILED_ATTEMPTS) {
            this.lockedUntilMs = Date.now() + this.currentLockoutMinutes * 60 * 1000;
            // Exponential backoff for subsequent lockouts
            this.currentLockoutMinutes *= 2;
        }
        return false;
    }
}
//# sourceMappingURL=lock.js.map