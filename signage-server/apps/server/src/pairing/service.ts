import { randomBytes, randomUUID } from 'node:crypto';
import type { Repository } from '../db/repository.js';
import type { KeyService } from '../keys/service.js';
import type {
  PairingRegisterRequest,
  PairingRegisterResponse,
  PairingStatusResponse
} from '@signage/protocol';
import {
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_EXPIRY_MINUTES,
  PAIRING_LONG_POLL_TIMEOUT_SECONDS
} from '@signage/protocol';
import type { Device, Pairing } from '../db/types.js';
import { hashDeviceToken } from '../security/secrets.js';

export class PairingService {
  // Handoff sementara di memori (tidak pernah ditulis ke db.json — SV-15 / SC-15 / SEC-T11)
  private pendingIssuedTokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private db: Repository,
    private keyService: KeyService
  ) {}

  private getPendingIssuedToken(deviceId: string): string | null {
    const entry = this.pendingIssuedTokens.get(deviceId);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.pendingIssuedTokens.delete(deviceId);
      return null;
    }
    return entry.token;
  }

  register(req: PairingRegisterRequest): PairingRegisterResponse {
    const deviceId = randomUUID();
    // 6-character alphanumeric uppercase code
    const code = randomBytes(4)
      .toString('hex')
      .slice(0, PAIRING_CODE_LENGTH)
      .toUpperCase();
    const qrToken = randomBytes(24).toString('hex');
    const pollToken = randomBytes(24).toString('hex');
    const expiresIn = PAIRING_CODE_EXPIRY_MINUTES * 60;

    const device: Device = {
      id: deviceId,
      public_key: req.public_key,
      platform: req.platform,
      mode: req.mode,
      version: req.version,
      capabilities: req.capabilities,
      created_at: Date.now()
    };
    this.db.saveDevice(device);

    const pairing: Pairing = {
      id: randomUUID(),
      code,
      qr_token: qrToken,
      poll_token: pollToken,
      device_id: deviceId,
      expires_at: Date.now() + expiresIn * 1000,
      used: false
    };
    this.db.savePairing(pairing);

    return {
      device_id: deviceId,
      pairing_code: code,
      qr_token: qrToken,
      poll_token: pollToken,
      expires_in: expiresIn
    };
  }

  async pollPairing(deviceId: string, pollToken: string): Promise<PairingStatusResponse> {
    const pairing = this.db.getPairingByDeviceId(deviceId);
    if (!pairing || pairing.poll_token !== pollToken) {
      return { status: 'expired' };
    }

    if (pairing.used) {
      const issuedToken = this.getPendingIssuedToken(deviceId);
      if (issuedToken) {
        return {
          status: 'paired',
          device_token: issuedToken,
          server_signing_keys: [this.keyService.getKeyInfo()]
        };
      }
      return { status: 'expired' };
    }

    if (pairing.expires_at < Date.now()) {
      return { status: 'expired' };
    }

    // Long poll wait loop (wait up to PAIRING_LONG_POLL_TIMEOUT_SECONDS)
    const startTime = Date.now();
    const maxWaitMs = PAIRING_LONG_POLL_TIMEOUT_SECONDS * 1000;

    while (Date.now() - startTime < maxWaitMs) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const current = this.db.getPairingByDeviceId(deviceId);
      if (current && current.used) {
        const issuedToken = this.getPendingIssuedToken(deviceId);
        if (issuedToken) {
          return {
            status: 'paired',
            device_token: issuedToken,
            server_signing_keys: [this.keyService.getKeyInfo()]
          };
        }
      }
    }

    return { status: 'pending' };
  }

  pairWithCodeOrToken(screenId: string, codeOrToken: string): { success: boolean; error?: string } {
    const cleanCode = (codeOrToken || '').trim().toUpperCase();
    let pairing = this.db.getPairingByCode(cleanCode);
    if (!pairing) {
      pairing = this.db.getPairingByQrToken((codeOrToken || '').trim());
    }

    if (!pairing) {
      return { success: false, error: 'Kode pairing atau QR token tidak ditemukan. Pastikan 6 karakter sesuai.' };
    }

    if (pairing.expires_at < Date.now() && !pairing.used) {
      return { success: false, error: 'Kode pairing sudah kedaluwarsa (berlaku 10 menit). Silakan buat kode baru pada layar.' };
    }

    const device = this.db.getDeviceById(pairing.device_id);
    if (!device) {
      return { success: false, error: 'Perangkat (node) tidak ditemukan' };
    }

    let screen = this.db.getScreenById(screenId);
    if (!screen) {
      screen = {
        id: screenId,
        name: `Screen ${screenId}`,
        orientation: 'landscape',
        timezone: 'Asia/Jakarta',
        critical: false,
        status: 'offline',
        created_at: Date.now()
      };
    }

    if (pairing.used) {
      const existingScreen = this.db.getScreenByDeviceId(pairing.device_id);
      if (existingScreen && existingScreen.id === screenId) {
        return { success: true };
      }
      if (!existingScreen) {
        // Device exists and token was issued, but not currently attached to any screen. Link it!
        screen.device_id = device.id;
        screen.capabilities = device.capabilities;
        this.db.saveScreen(screen);
        return { success: true };
      }
      return { success: false, error: `Kode pairing sudah terhubung ke layar "${existingScreen.name || existingScreen.id}".` };
    }

    const deviceToken = `dev_tok_${randomBytes(32).toString('hex')}`;
    // SV-15 / SC-15: hanya simpan hash SHA-256 token di database; token plaintext hanya di RAM sementara saat handoff pairing
    device.token_hash = hashDeviceToken(deviceToken);
    delete device.raw_token;
    this.db.saveDevice(device);

    this.pendingIssuedTokens.set(device.id, {
      token: deviceToken,
      expiresAt: Date.now() + PAIRING_CODE_EXPIRY_MINUTES * 60 * 1000
    });

    pairing.used = true;
    delete pairing.device_token;
    this.db.savePairing(pairing);

    // Link device to screen
    screen.device_id = device.id;
    screen.capabilities = device.capabilities;
    this.db.saveScreen(screen);

    return { success: true };
  }

  revokeDevice(deviceId: string): boolean {
    const device = this.db.getDeviceById(deviceId);
    if (!device) return false;
    this.pendingIssuedTokens.delete(deviceId);
    device.revoked_at = Date.now();
    this.db.saveDevice(device);

    const screen = this.db.getScreenByDeviceId(deviceId);
    if (screen) {
      screen.status = 'offline';
      screen.device_id = null;
      this.db.saveScreen(screen);
    }
    return true;
  }
}
