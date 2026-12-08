import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Repository } from '../db/repository.js';
import type { KeyService } from '../keys/service.js';
import type {
  PairingRegisterRequest,
  PairingRegisterResponse,
  PairingStatusResponse
} from '@signage/protocol';
import {
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_CODE_EXPIRY_MINUTES,
  PAIRING_LONG_POLL_TIMEOUT_SECONDS
} from '@signage/protocol';
import type { Device, Pairing } from '../db/types.js';
import { hashDeviceToken } from '../security/secrets.js';

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * S1-5: Menghasilkan kode pairing 8 karakter dari alfabet tanpa karakter ambigu (`0/O/1/I/L`)
 * menggunakan `crypto.randomInt` yang seragam secara kriptografis.
 */
export function generatePairingCode(): string {
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[randomInt(0, PAIRING_CODE_ALPHABET.length)];
  }
  return code;
}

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

  async register(req: PairingRegisterRequest): Promise<PairingRegisterResponse> {
    const deviceId = randomUUID();
    // S1-5: 8-character unambiguous uppercase code using crypto.randomInt
    const code = generatePairingCode();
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

    const pairing: Pairing = {
      id: randomUUID(),
      code,
      qr_token: qrToken,
      poll_token: pollToken,
      device_id: deviceId,
      expires_at: Date.now() + expiresIn * 1000,
      used: false
    };

    await this.db.withTransaction(async (tx) => {
      await tx.saveDevice(device);
      await tx.savePairing(pairing);
    });

    return {
      device_id: deviceId,
      pairing_code: code,
      qr_token: qrToken,
      poll_token: pollToken,
      expires_in: expiresIn
    };
  }

  async pollPairing(deviceId: string, pollToken: string): Promise<PairingStatusResponse> {
    const pairing = await this.db.getPairingByDeviceId(deviceId);
    if (!pairing || !constantTimeStringEqual(pairing.poll_token, pollToken)) {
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
      const current = await this.db.getPairingByDeviceId(deviceId);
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

  async pairWithCodeOrToken(
    screenId: string,
    codeOrToken: string
  ): Promise<{ success: boolean; error?: string }> {
    return await this.db.withTransaction(async (tx) => {
      const cleanCode = (codeOrToken || '').trim().toUpperCase();
      let pairing = await tx.getPairingByCode(cleanCode);
      if (!pairing) {
        pairing = await tx.getPairingByQrToken((codeOrToken || '').trim());
      }

      if (!pairing) {
        return {
          success: false,
          error: `Kode pairing atau QR token tidak ditemukan. Pastikan ${PAIRING_CODE_LENGTH} karakter sesuai.`
        };
      }

      if (pairing.expires_at < Date.now() && !pairing.used) {
        return { success: false, error: 'Kode pairing sudah kedaluwarsa (berlaku 10 menit). Silakan buat kode baru pada layar.' };
      }

      const device = await tx.getDeviceById(pairing.device_id);
      if (!device) {
        return { success: false, error: 'Perangkat (node) tidak ditemukan' };
      }

      let screen = await tx.getScreenById(screenId);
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
        const existingScreen = await tx.getScreenByDeviceId(pairing.device_id);
        if (existingScreen && existingScreen.id === screenId) {
          return { success: true };
        }
        if (!existingScreen) {
          screen.device_id = device.id;
          screen.capabilities = device.capabilities;
          await tx.saveScreen(screen);
          return { success: true };
        }
        return { success: false, error: `Kode pairing sudah terhubung ke layar "${existingScreen.name || existingScreen.id}".` };
      }

      const deviceToken = `dev_tok_${randomBytes(32).toString('hex')}`;
      // SV-15 / SC-15: hanya simpan hash SHA-256 token di database; token plaintext hanya di RAM sementara saat handoff pairing
      device.token_hash = hashDeviceToken(deviceToken);
      delete device.raw_token;
      await tx.saveDevice(device);

      this.pendingIssuedTokens.set(device.id, {
        token: deviceToken,
        expiresAt: Date.now() + PAIRING_CODE_EXPIRY_MINUTES * 60 * 1000
      });

      pairing.used = true;
      delete pairing.device_token;
      await tx.savePairing(pairing);

      // Link device to screen
      screen.device_id = device.id;
      screen.capabilities = device.capabilities;
      await tx.saveScreen(screen);

      return { success: true };
    });
  }

  async autoPairDeviceToGroup(params: {
    deviceId: string;
    nodeName: string;
    groupId: string | null;
    pinVerifier?: any;
  }): Promise<{
    screen_id: string;
    group_id: string | null;
    device_token: string;
    server_signing_keys: ReturnType<KeyService['getKeyInfo']>[];
  }> {
    return await this.db.withTransaction(async (tx) => {
      const device = await tx.getDeviceById(params.deviceId);
      if (!device) {
        throw new Error('Perangkat tidak ditemukan saat auto-pairing');
      }
      const pairing = await tx.getPairingByDeviceId(params.deviceId);
      const screenId = `screen-${randomUUID().slice(0, 8)}`;
      const deviceToken = `dev_tok_${randomBytes(32).toString('hex')}`;

      device.token_hash = hashDeviceToken(deviceToken);
      delete device.raw_token;
      await tx.saveDevice(device);

      this.pendingIssuedTokens.set(device.id, {
        token: deviceToken,
        expiresAt: Date.now() + PAIRING_CODE_EXPIRY_MINUTES * 60 * 1000
      });

      if (pairing) {
        pairing.used = true;
        delete pairing.device_token;
        await tx.savePairing(pairing);
      }

      await tx.saveScreen({
        id: screenId,
        name: params.nodeName || `Screen ${screenId}`,
        group_id: params.groupId,
        orientation: 'landscape',
        timezone: 'Asia/Jakarta',
        critical: false,
        device_id: device.id,
        status: 'offline',
        capabilities: device.capabilities,
        pin_verifier: params.pinVerifier || null,
        created_at: Date.now()
      });

      return {
        screen_id: screenId,
        group_id: params.groupId,
        device_token: deviceToken,
        server_signing_keys: [this.keyService.getKeyInfo()]
      };
    });
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    return await this.db.withTransaction(async (tx) => {
      const device = await tx.getDeviceById(deviceId);
      if (!device) return false;
      this.pendingIssuedTokens.delete(deviceId);
      device.revoked_at = Date.now();
      await tx.saveDevice(device);

      const screen = await tx.getScreenByDeviceId(deviceId);
      if (screen) {
        screen.status = 'offline';
        screen.device_id = null;
        await tx.saveScreen(screen);
      }
      return true;
    });
  }
}
