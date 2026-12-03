import type { LockManager } from './lock.js';

export type SetupOverlayMode = 'playback' | 'pin_prompt' | 'setup_form' | 'pairing_code';

export interface PinSubmitResult {
  unlocked: boolean;
  lockedOut: boolean;
  remainingSeconds: number;
  failedAttempts: number;
}

/**
 * Pengawal pembukaan layar Setup / Keluar Kiosk / Ganti Server (ND-08 / NF-01 / SEC-T30).
 * Pada node `PAIRED`, formulir setup TIDAK PERNAH dirender sebelum PIN benar diverifikasi.
 */
export class SetupGuard {
  private mode: SetupOverlayMode;
  private isPaired: boolean;

  constructor(
    private lock: LockManager,
    isPaired: boolean
  ) {
    this.isPaired = isPaired;
    this.mode = isPaired ? 'playback' : 'setup_form';
  }

  setPaired(paired: boolean): void {
    this.isPaired = paired;
    this.lock.setRequirePin(paired);
    if (paired && this.mode !== 'playback') {
      this.mode = 'playback';
    }
  }

  getIsPaired(): boolean {
    return this.isPaired;
  }

  getMode(): SetupOverlayMode {
    return this.mode;
  }

  shouldRenderPinPrompt(): boolean {
    return this.mode === 'pin_prompt';
  }

  shouldRenderSetupForm(): boolean {
    return this.mode === 'setup_form';
  }

  shouldRenderPairingCode(): boolean {
    return this.mode === 'pairing_code';
  }

  /**
   * Dipanggil saat pengguna menekan `Ctrl+S`, tombol Setup, atau meminta keluar kiosk.
   * Node PAIRED wajib melewati prompt PIN lebih dulu; node belum PAIRED langsung ke setup awal.
   */
  requestOpenSetup(): SetupOverlayMode {
    if (this.isPaired) {
      this.mode = 'pin_prompt';
    } else {
      this.mode = 'setup_form';
    }
    return this.mode;
  }

  async submitPin(pinInput: string): Promise<PinSubmitResult> {
    if (!this.isPaired) {
      this.mode = 'setup_form';
      return { unlocked: true, lockedOut: false, remainingSeconds: 0, failedAttempts: 0 };
    }

    const ok = await this.lock.verifyPin(pinInput);
    if (ok) {
      this.mode = 'setup_form';
      return { unlocked: true, lockedOut: false, remainingSeconds: 0, failedAttempts: 0 };
    }

    this.mode = 'pin_prompt';
    return {
      unlocked: false,
      lockedOut: this.lock.isLockedOut(),
      remainingSeconds: this.lock.getLockoutRemainingSeconds(),
      failedAttempts: this.lock.getFailedAttempts()
    };
  }

  enterPairingCodeView(): void {
    this.mode = 'pairing_code';
  }

  cancelToPlayback(): void {
    if (this.isPaired) {
      this.mode = 'playback';
    } else {
      this.mode = 'setup_form';
    }
  }

  /**
   * ND-08: Mengganti server atau mereset identitas pada node PAIRED hanya boleh setelah PIN
   * diverifikasi (mode === 'setup_form') DAN konfirmasi ganda eksplisit (`doubleConfirmed === true`).
   */
  canApplyServerChange(doubleConfirmed: boolean): boolean {
    if (!this.isPaired) {
      return this.mode === 'setup_form';
    }
    return this.mode === 'setup_form' && doubleConfirmed === true;
  }
}
