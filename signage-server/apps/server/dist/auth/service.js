import { randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';
export class AuthService {
    db;
    constructor(db) {
        this.db = db;
    }
    hashPassword(password) {
        const salt = randomBytes(16).toString('hex');
        const hash = scryptSync(password, salt, 64).toString('hex');
        return `${salt}:${hash}`;
    }
    verifyPassword(password, combinedHash) {
        try {
            const [salt, originalHash] = combinedHash.split(':');
            if (!salt || !originalHash)
                return false;
            const hash = scryptSync(password, salt, 64).toString('hex');
            return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(originalHash, 'hex'));
        }
        catch {
            return false;
        }
    }
    generateTotpSecret() {
        // 20 bytes secret base32 encoded
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
        const bytes = randomBytes(20);
        let secret = '';
        for (let i = 0; i < bytes.length; i++) {
            secret += chars[bytes[i] % 32];
        }
        return secret;
    }
    generateTotpCode(secret, timestamp = Date.now()) {
        const epoch = Math.floor(timestamp / 1000);
        const counter = Math.floor(epoch / 30);
        const buf = Buffer.alloc(8);
        buf.writeBigInt64BE(BigInt(counter), 0);
        const hmac = createHmac('sha1', Buffer.from(secret, 'utf8'));
        hmac.update(buf);
        const digest = hmac.digest();
        const offset = digest[digest.length - 1] & 0xf;
        const code = ((digest[offset] & 0x7f) << 24) |
            ((digest[offset + 1] & 0xff) << 16) |
            ((digest[offset + 2] & 0xff) << 8) |
            (digest[offset + 3] & 0xff);
        return (code % 1000000).toString().padStart(6, '0');
    }
    verifyTotp(secret, inputCode, timestamp = Date.now()) {
        const trimmed = inputCode.trim();
        // Check current, previous, and next intervals (±30s drift)
        for (const offset of [-30000, 0, 30000]) {
            if (this.generateTotpCode(secret, timestamp + offset) === trimmed) {
                return true;
            }
        }
        return false;
    }
    createSession(user) {
        const sessionId = randomBytes(32).toString('hex');
        const csrfToken = randomBytes(24).toString('hex');
        const session = {
            id: sessionId,
            user_id: user.id,
            csrf_token: csrfToken,
            expires_at: Date.now() + 24 * 60 * 60 * 1000 // 24 hours
        };
        this.db.createSession(session);
        return { session, csrfToken };
    }
    hasRole(userRole, requiredRole) {
        const hierarchy = {
            admin: 3,
            contributor: 2,
            user: 1
        };
        return hierarchy[userRole] >= hierarchy[requiredRole];
    }
}
//# sourceMappingURL=service.js.map