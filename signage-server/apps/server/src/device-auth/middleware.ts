import type { FastifyRequest, FastifyReply } from 'fastify';
import {
  CLOCK_SKEW_TOLERANCE_SECONDS,
  formatRestStringToSign,
  verifyP1363,
  type AuthErrorBody,
  type AuthErrorCode
} from '@signage/protocol';
import type { Repository } from '../db/repository.js';
import { verifyDeviceToken } from '../security/secrets.js';
import { createPublicKey } from 'node:crypto';

export function createDeviceAuthMiddleware(db: Repository) {
  return async function deviceAuthMiddleware(req: FastifyRequest, reply: FastifyReply) {
    const nowMs = Date.now();
    reply.header('X-Server-Time', nowMs);

    const deny = (status: 401 | 404 | 409, code: AuthErrorCode, error: string) => {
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

    const authHeader = req.headers['authorization'];
    const deviceId = req.headers['x-device-id'] as string;
    const tsHeader = req.headers['x-ts'] as string;
    const nonce = req.headers['x-nonce'] as string;
    const sig = req.headers['x-sig'] as string;

    if (!authHeader || !authHeader.startsWith('Device ') || !deviceId || !tsHeader || !nonce || !sig) {
      deny(401, 'bad_request_auth', 'Missing required device authentication headers');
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

    if (!verifyDeviceToken(token, device.token_hash)) {
      deny(401, 'invalid_token', 'Invalid device token');
      return;
    }

    // 3. Anti-replay nonce check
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

    // 4. Verify ECDSA signature (IEEE P1363)
    const method = req.method;
    // URL without query params or raw url
    const path = req.url.split('?')[0];
    const bodyStr = req.body ? JSON.stringify(req.body) : '';
    const stringToSign = formatRestStringToSign(method, path, tsSec, nonce, bodyStr);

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

    // Store nonce valid for 5 minutes
    try {
      await db.saveNonce(deviceId, nonce, nowMs + CLOCK_SKEW_TOLERANCE_SECONDS * 1000);
    } catch {
      denyUnavailable();
      return;
    }

    // Attach device info to request context
    (req as any).device = device;
  };
}
