import { pbkdf2 } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  PIN_MIN_DIGITS,
  PIN_MAX_FAILED_ATTEMPTS,
  PIN_PBKDF2_ITERATIONS,
  base64UrlEncode,
  base64UrlDecode,
  type PinVerifier
} from '@signage/protocol';
import type { StorageAdapter } from './adapters.js';
import type { ClockManager } from './clock.js';
import type { TelemetryManager } from './telemetry.js';

export const PIN_LOCK_STATE_STORAGE_KEY = 'pin_lock_state';

/**
 * Jadwal eskalasi penguncian PIN sesuai ND-08 (docs/SECURITY.md §3.2):
 * 5 salah -> 5 menit, lalu 15 menit, lalu 60 menit.
 */
export const PIN_LOCKOUT_SCHEDULE_MINUTES = [5, 15, 60] as const;

export interface PersistedLockState {
  failedAttempts: number;
  lockoutTier: number;
  lockedUntilMs: number;
  lastAttemptMs: number;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function derivePbkdf2Sha256(
  pin: string,
  saltBytes: Uint8Array,
  iterations: number
): Promise<Uint8Array> {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) {
    try {
      const enc = new TextEncoder();
      const keyMaterial = await globalThis.crypto.subtle.importKey(
        'raw',
        enc.encode(pin),
        { name: 'PBKDF2' },
        false,
        ['deriveBits']
      );
      const derived = await globalThis.crypto.subtle.deriveBits(
        {
          name: 'PBKDF2',
          salt: saltBytes as any,
          iterations,
          hash: 'SHA-256'
        },
        keyMaterial,
        256
      );
      return new Uint8Array(derived);
    } catch (e) {
      console.warn('WebCrypto deriveBits failed, falling back to noble PBKDF2:', e);
    }
  }
  // Pure-JS fallback for environments where crypto.subtle is unavailable
  return pbkdf2(sha256, pin, saltBytes, { c: iterations, dkLen: 32 });
}

export class LockManager {
  private pinVerifier: PinVerifier | null = null;
  private requirePin = false;
  private failedAttempts = 0;
  private lockoutTier = 0;
  private lockedUntilMs = 0;
  private lastAttemptMs = 0;
  private stateLoaded = false;

  constructor(
    private telemetry: TelemetryManager,
    private storage?: StorageAdapter,
    private clock?: ClockManager
  ) {}

  private nowMs(): number {
    return this.clock ? this.clock.getCorrectedTimeMs() : Date.now();
  }

  setPinVerifier(verifier: PinVerifier | null) {
    this.pinVerifier = verifier;
  }

  hasPinVerifier(): boolean {
    return this.pinVerifier !== null;
  }

  /**
   * Aktifkan mode fail-closed pada node PAIRED (ND-08): bila `requirePin` aktif tetapi
   * `pinVerifier` belum tersedia, verifikasi PIN wajib menolak (`false`).
   */
  setRequirePin(required: boolean) {
    this.requirePin = required;
  }

  async loadState(): Promise<void> {
    this.stateLoaded = true;
    if (!this.storage) return;

    if (this.clock) {
      await this.clock.loadAnchor(this.storage);
    }

    try {
      const raw = await this.storage.getItem(PIN_LOCK_STATE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedLockState>;
      if (typeof parsed.failedAttempts === 'number' && parsed.failedAttempts >= 0) {
        this.failedAttempts = parsed.failedAttempts;
      }
      if (typeof parsed.lockoutTier === 'number' && parsed.lockoutTier >= 0) {
        this.lockoutTier = parsed.lockoutTier;
      }
      if (typeof parsed.lockedUntilMs === 'number' && parsed.lockedUntilMs >= 0) {
        this.lockedUntilMs = parsed.lockedUntilMs;
      }
      if (typeof parsed.lastAttemptMs === 'number' && parsed.lastAttemptMs >= 0) {
        this.lastAttemptMs = parsed.lastAttemptMs;
      }
    } catch {
      // Abaikan state rusak
    }
  }

  private async persistState(): Promise<void> {
    if (!this.storage) return;
    const state: PersistedLockState = {
      failedAttempts: this.failedAttempts,
      lockoutTier: this.lockoutTier,
      lockedUntilMs: this.lockedUntilMs,
      lastAttemptMs: this.lastAttemptMs
    };
    await this.storage.setItem(PIN_LOCK_STATE_STORAGE_KEY, JSON.stringify(state));
    if (this.clock) {
      await this.clock.persistAnchor(this.storage);
    }
  }

  getFailedAttempts(): number {
    return this.failedAttempts;
  }

  isLockedOut(): boolean {
    return this.nowMs() < this.lockedUntilMs;
  }

  getLockoutRemainingSeconds(): number {
    if (!this.isLockedOut()) return 0;
    return Math.ceil((this.lockedUntilMs - this.nowMs()) / 1000);
  }

  static async createVerifier(pin: string): Promise<PinVerifier> {
    if (pin.length < PIN_MIN_DIGITS) {
      throw new Error(`PIN must be at least ${PIN_MIN_DIGITS} digits`);
    }
    const saltBytes = new Uint8Array(16);
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
      globalThis.crypto.getRandomValues(saltBytes);
    } else {
      for (let i = 0; i < 16; i++) saltBytes[i] = Math.floor(Math.random() * 256);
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

  async verifyPin(pinInput: string): Promise<boolean> {
    if (!this.stateLoaded && this.storage) {
      await this.loadState();
    }

    if (this.isLockedOut()) {
      return false;
    }

    if (!this.pinVerifier) {
      // Fail-closed saat node berstatus PAIRED (requirePin=true)
      return !this.requirePin;
    }

    const saltBytes = base64UrlDecode(this.pinVerifier.salt);
    const expectedBytes = base64UrlDecode(this.pinVerifier.hash);
    const derived = await derivePbkdf2Sha256(
      pinInput,
      saltBytes,
      this.pinVerifier.iter
    );

    const now = this.nowMs();
    this.lastAttemptMs = now;

    if (constantTimeEqual(derived, expectedBytes)) {
      // Sukses: reset penghitung & lockout, lalu persist
      this.failedAttempts = 0;
      this.lockoutTier = 0;
      this.lockedUntilMs = 0;
      await this.persistState();
      return true;
    }

    // Gagal: tingkatkan penghitung dan terapkan jadwal lockout ND-08 (5 -> 15 -> 60 menit)
    this.failedAttempts += 1;
    await this.telemetry.recordEvent('pin_fail', { attempts: this.failedAttempts });

    if (this.failedAttempts >= PIN_MAX_FAILED_ATTEMPTS) {
      const tierIdx = Math.min(this.lockoutTier, PIN_LOCKOUT_SCHEDULE_MINUTES.length - 1);
      const lockoutMinutes = PIN_LOCKOUT_SCHEDULE_MINUTES[tierIdx];
      this.lockedUntilMs = now + lockoutMinutes * 60 * 1000;
      this.lockoutTier = Math.min(this.lockoutTier + 1, PIN_LOCKOUT_SCHEDULE_MINUTES.length - 1);
    }

    await this.persistState();
    return false;
  }
}
