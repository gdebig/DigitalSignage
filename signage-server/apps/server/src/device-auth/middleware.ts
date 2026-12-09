import type { FastifyRequest, FastifyReply } from 'fastify';
import {
  CLOCK_SKEW_TOLERANCE_SECONDS,
  formatRestStringToSign,
  formatRestStringToSignV2,
  verifyP1363,
  type AuthErrorBody,
  type AuthErrorCode
} from '@signage/protocol';
import type { Repository } from '../db/repository.js';
import { verifyDeviceToken } from '../security/secrets.js';
import { MAX_PLAYER_REST_BODY_BYTES, MAX_PLAYER_UPLOAD_BODY_BYTES } from '../security/validation.js';
import { createPublicKey } from 'node:crypto';

import type { SecurityEventKind } from '../security/monitor.js';

export const NONCE_TTL_SECONDS = CLOCK_SKEW_TOLERANCE_SECONDS * 2; // 10 menit (SC-05)

export interface DeviceAuthOptions {
  sigV1DeprecationDate?: string;
  serverStartedAtSec?: number;
  onSecurityEvent?: (kind: SecurityEventKind, meta: { actor?: string; ip?: string; detail?: Record<string, any> }) => void;
}

export function createDeviceAuthMiddleware(db: Repository, options: DeviceAuthOptions = {}) {
  const deprecationMs =
    options.sigV1DeprecationDate && Number.isFinite(Date.parse(options.sigV1DeprecationDate))
      ? Date.parse(options.sigV1DeprecationDate)
      : null;

  return async function deviceAuthMiddleware(req: FastifyRequest, reply: FastifyReply) {
    const nowMs = Date.now();
    reply.header('X-Server-Time', nowMs);

    const deny = (status: 401 | 404 | 409, code: AuthErrorCode, error: string) => {
      if (options.onSecurityEvent) {
        const actor = typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'] : undefined;
        const ip = req.ip || 'unknown';
        const kind: SecurityEventKind =
          code === 'nonce_reused'
            ? 'replay_detected'
            : code === 'bad_signature'
              ? 'bad_signature'
              : code === 'clock_skew'
                ? 'clock_skew'
                : code === 'device_revoked'
                  ? 'device_revoked_use'
                  : 'auth_fail';
        options.onSecurityEvent(kind, { actor, ip, detail: { code } });
      }
      const body: AuthErrorBody = {
        error,
        code,
        server_time: nowMs
      };
      reply.status(status).send(body);
    };

    const denyUnavailable = () => {
      reply
        .header('Retry-After', '5')
        .status(503)
        .send({
          error: 'Database temporarily unavailable',
          code: 'service_unavailable',
          server_time: nowMs
        });
    };

    // SC-09: Batas ukuran badan REST rute node (256 KiB standar, 3 MiB untuk unggahan screenshot)
    const rawBodyBuf: Buffer | undefined = (req as any).rawBody;
    const rawPath = (req.url || '').split('?')[0];
    const maxBodyBytes =
      rawPath === '/api/v1/player/uploads' ? MAX_PLAYER_UPLOAD_BODY_BYTES : MAX_PLAYER_REST_BODY_BYTES;
    if (rawBodyBuf && rawBodyBuf.length > maxBodyBytes) {
      reply.status(413).send({
        error: 'Payload exceeds allowed limit for player route',
        code: 'payload_too_large',
        server_time: nowMs
      });
      return;
    }

    const authHeader = req.headers['authorization'];
    const deviceId = req.headers['x-device-id'] as string;
    const tsHeader = req.headers['x-ts'] as string;
    const nonce = req.headers['x-nonce'] as string;
    const sig = req.headers['x-sig'] as string;
    const sigVerRaw = req.headers['x-sig-ver'];
    const sigVer = typeof sigVerRaw === 'string' && sigVerRaw.trim() ? sigVerRaw.trim() : '1';

    if (!authHeader || !authHeader.startsWith('Device ') || !deviceId || !tsHeader || !nonce || !sig) {
      deny(401, 'bad_request_auth', 'Missing required device authentication headers');
      return;
    }

    if (sigVer !== '1' && sigVer !== '2') {
      deny(401, 'bad_request_auth', 'Unsupported X-Sig-Ver header');
      return;
    }

    if (sigVer === '1' && deprecationMs !== null && nowMs >= deprecationMs) {
      deny(401, 'bad_request_auth', 'Signature v1 is deprecated; X-Sig-Ver: 2 is required');
      return;
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      deny(401, 'bad_request_auth', 'Missing required device authentication headers');
      return;
    }

    const trimmedTs = String(tsHeader).trim();
    if (!/^\d+$/.test(trimmedTs)) {
      deny(401, 'bad_request_auth', 'Invalid timestamp header');
      return;
    }
    const tsSec = Number.parseInt(trimmedTs, 10);
    if (!Number.isSafeInteger(tsSec)) {
      deny(401, 'bad_request_auth', 'Invalid timestamp header');
      return;
    }

    // 1. Clock skew check (±5 minutes)
    const currentSec = Math.floor(nowMs / 1000);
    if (Math.abs(currentSec - tsSec) > CLOCK_SKEW_TOLERANCE_SECONDS) {
      deny(401, 'clock_skew', 'Timestamp outside clock skew tolerance (±5m)');
      return;
    }

    // 1b. S1-4: Bila repository belum siap/turun, arahkan node sebagai transient (503 + Retry-After), BUKAN 401!
    try {
      if (!(await db.isHealthy())) {
        denyUnavailable();
        return;
      }
    } catch {
      denyUnavailable();
      return;
    }

    // 2. Fetch device
    let device;
    try {
      device = await db.getDeviceById(deviceId);
    } catch {
      denyUnavailable();
      return;
    }
    if (!device) {
      deny(401, 'device_not_found', 'Device not found');
      return;
    }

    if (device.revoked_at) {
      deny(401, 'device_revoked', 'Device token revoked');
      return;
    }

    const matchesCurrent = verifyDeviceToken(token, device.token_hash);
    const matchesPreviousGrace =
      !matchesCurrent &&
      Boolean(device.previous_token_hash) &&
      typeof device.previous_token_expires_at === 'number' &&
      nowMs <= device.previous_token_expires_at &&
      verifyDeviceToken(token, device.previous_token_hash);

    if (!matchesCurrent && !matchesPreviousGrace) {
      deny(401, 'invalid_token', 'Invalid device token');
      return;
    }

    // SC-15: Saat perangkat mengonfirmasi pemakaian token baru, langsung akhiri masa tenggang token lama
    if (matchesCurrent && device.previous_token_hash) {
      device.previous_token_hash = null;
      device.previous_token_expires_at = null;
      void Promise.resolve(db.saveDevice(device)).catch(() => {});
    }

    // 3. Anti-replay nonce check (SC-05)
    let nonceExists = false;
    try {
      nonceExists = await db.hasNonce(deviceId, nonce);
    } catch {
      denyUnavailable();
      return;
    }
    if (nonceExists) {
      deny(409, 'nonce_reused', 'Nonce already used within tolerance window');
      return;
    }

    // 4. Verify ECDSA signature (IEEE P1363) — SC-04 v2 raw bytes + query + device_id, atau kompatibilitas v1
    const method = req.method;
    let stringToSign: string;
    if (sigVer === '2') {
      const rawBody: string | Uint8Array =
        rawBodyBuf !== undefined ? rawBodyBuf : req.body ? JSON.stringify(req.body) : '';
      stringToSign = formatRestStringToSignV2(method, req.url, deviceId, tsSec, nonce, rawBody);
    } else {
      const path = rawPath;
      const bodyStr = req.body ? JSON.stringify(req.body) : '';
      stringToSign = formatRestStringToSign(method, path, tsSec, nonce, bodyStr);
    }

    let publicKeyPemOrObj: any;
    try {
      publicKeyPemOrObj = createPublicKey({
        key: device.public_key as any,
        format: 'jwk'
      });
    } catch {
      deny(401, 'bad_signature', 'Malformed device public key');
      return;
    }

    const valid = verifyP1363(publicKeyPemOrObj, stringToSign, sig);
    if (!valid) {
      deny(401, 'bad_signature', 'Invalid cryptographic signature');
      return;
    }

    // Store nonce valid for 10 minutes (2 × clock skew tolerance, SC-05)
    try {
      await db.saveNonce(deviceId, nonce, nowMs + NONCE_TTL_SECONDS * 1000);
    } catch {
      denyUnavailable();
      return;
    }

    // Attach device info to request context
    (req as any).device = device;
    (req as any).sigVer = sigVer;
  };
}
