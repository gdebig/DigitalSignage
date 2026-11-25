import { CLOCK_SKEW_TOLERANCE_SECONDS, formatRestStringToSign, verifyP1363 } from '@signage/protocol';
import { createPublicKey } from 'node:crypto';
export function createDeviceAuthMiddleware(db) {
    return async function deviceAuthMiddleware(req, reply) {
        const nowMs = Date.now();
        reply.header('X-Server-Time', nowMs);
        const authHeader = req.headers['authorization'];
        const deviceId = req.headers['x-device-id'];
        const tsHeader = req.headers['x-ts'];
        const nonce = req.headers['x-nonce'];
        const sig = req.headers['x-sig'];
        if (!authHeader || !authHeader.startsWith('Device ') || !deviceId || !tsHeader || !nonce || !sig) {
            reply.status(401).send({ error: 'Missing required device authentication headers' });
            return;
        }
        const token = authHeader.slice(7).trim();
        const tsSec = parseInt(tsHeader, 10);
        if (isNaN(tsSec)) {
            reply.status(401).send({ error: 'Invalid timestamp header' });
            return;
        }
        // 1. Clock skew check (±5 minutes)
        const currentSec = Math.floor(nowMs / 1000);
        if (Math.abs(currentSec - tsSec) > CLOCK_SKEW_TOLERANCE_SECONDS) {
            reply.status(401).send({ error: 'Timestamp outside clock skew tolerance (±5m)' });
            return;
        }
        // 2. Fetch device
        const device = db.getDeviceById(deviceId);
        if (!device) {
            reply.status(401).send({ error: 'Device not found' });
            return;
        }
        if (device.revoked_at) {
            reply.status(401).send({ error: 'Device token revoked' });
            return;
        }
        if (device.raw_token !== token) {
            reply.status(401).send({ error: 'Invalid device token' });
            return;
        }
        // 3. Anti-replay nonce check
        if (db.hasNonce(deviceId, nonce)) {
            reply.status(409).send({ error: 'Nonce already used within tolerance window' });
            return;
        }
        // 4. Verify ECDSA signature (IEEE P1363)
        const method = req.method;
        // URL without query params or raw url
        const path = req.url.split('?')[0];
        const bodyStr = req.body ? JSON.stringify(req.body) : '';
        const stringToSign = formatRestStringToSign(method, path, tsSec, nonce, bodyStr);
        let publicKeyPemOrObj;
        try {
            publicKeyPemOrObj = createPublicKey({
                key: device.public_key,
                format: 'jwk'
            });
        }
        catch {
            reply.status(401).send({ error: 'Malformed device public key' });
            return;
        }
        const valid = verifyP1363(publicKeyPemOrObj, stringToSign, sig);
        if (!valid) {
            reply.status(401).send({ error: 'Invalid cryptographic signature' });
            return;
        }
        // Store nonce valid for 5 minutes
        db.saveNonce(deviceId, nonce, nowMs + CLOCK_SKEW_TOLERANCE_SECONDS * 1000);
        // Attach device info to request context
        req.device = device;
    };
}
//# sourceMappingURL=middleware.js.map