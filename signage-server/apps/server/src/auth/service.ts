import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual
} from 'node:crypto';
import { argon2id } from '@noble/hashes/argon2.js';
import type { Repository } from '../db/repository.js';
import type { User, Session, UserRole } from '../db/types.js';

export const SESSION_ABSOLUTE_TTL_MS = 8 * 60 * 60 * 1000; // 8 jam (SV-05)
export const SESSION_ADMIN_IDLE_MS = 15 * 60 * 1000; // 15 menit (SV-05)
export const SESSION_USER_IDLE_MS = 30 * 60 * 1000; // 30 menit (SV-05)

const ARGON2_PROD_M = 65536; // 64 MiB (SV-04)
const ARGON2_PROD_T = 3;
const ARGON2_PROD_P = 1;
const ARGON2_TEST_M = 4096; // 4 MiB untuk kecepatan test suite
const ARGON2_TEST_T = 1;
const ARGON2_TEST_P = 1;
const ARGON2_DK_LEN = 32;

const COMMON_WEAK_PASSWORDS = new Set([
  'password1234',
  'password12345',
  'password123456',
  'password12345678',
  '123456789012',
  '1234567890123',
  '12345678901234',
  'qwerty123456',
  'qwertyuiop12',
  'qwertyuiop123',
  'admin123456',
  'admin123456!',
  'administrator',
  'administrator1',
  'changeme1234',
  'changeme12345',
  'signage123456',
  'welcome12345',
  'letmein12345',
  'iloveyou1234',
  '000000000000',
  '111111111111',
  'aaaaaaaaaaaa'
]);

export interface PasswordPolicyResult {
  ok: boolean;
  error?: string;
}

/**
 * SV-03 / SV-04 / SK1-1: Kebijakan sandi keras:
 * - Minimal 12 karakter
 * - Tidak sama dengan username (case-insensitive)
 * - Ditolak jika berada pada daftar sandi umum/lemah atau semua karakter sama/angka berurutan
 */
export function validatePasswordPolicy(password: string, username?: string): PasswordPolicyResult {
  const raw = typeof password === 'string' ? password : '';
  if (raw.length < 12) {
    return { ok: false, error: 'Kata sandi minimal 12 karakter' };
  }
  const lowered = raw.trim().toLowerCase();
  if (username && lowered === username.trim().toLowerCase()) {
    return { ok: false, error: 'Kata sandi tidak boleh sama dengan username' };
  }
  if (COMMON_WEAK_PASSWORDS.has(lowered)) {
    return { ok: false, error: 'Kata sandi terlalu umum; gunakan kombinasi yang lebih kuat' };
  }
  if (/^\d+$/.test(raw) || new Set(raw).size < 4) {
    return { ok: false, error: 'Kata sandi terlalu lemah; gunakan variasi karakter' };
  }
  return { ok: true };
}

function toBase64NoPad(buf: Uint8Array): string {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '');
}

function fromBase64NoPad(str: string): Buffer {
  const padLen = (4 - (str.length % 4)) % 4;
  return Buffer.from(str + '='.repeat(padLen), 'base64');
}

function hashRecoveryCode(code: string): string {
  const normalized = code.trim().toUpperCase().replace(/\s+/g, '');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export class AuthService {
  private readonly totpEncKey: Buffer;

  constructor(private db: Repository, secretsKey?: string) {
    const ikm = Buffer.from(secretsKey && secretsKey.trim() ? secretsKey.trim() : 'signage-dev-ephemeral-secrets-key', 'utf8');
    this.totpEncKey = Buffer.from(
      hkdfSync('sha256', ikm, Buffer.from('signage-totp-salt-v1', 'utf8'), Buffer.from('totp-secret-aes256gcm', 'utf8'), 32)
    );
  }

  /**
   * SK1-1 / SV-04: Hash sandi dengan Argon2id (PHC format).
   * Produksi & `productionParams: true` menggunakan m=65536 (64 MiB), t=3, p=1.
   */
  hashPassword(password: string, options?: { productionParams?: boolean }): string {
    const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
    const useProd = Boolean(options?.productionParams) || !isTest;
    const m = useProd ? ARGON2_PROD_M : ARGON2_TEST_M;
    const t = useProd ? ARGON2_PROD_T : ARGON2_TEST_T;
    const p = useProd ? ARGON2_PROD_P : ARGON2_TEST_P;

    const salt = randomBytes(16);
    const derived = argon2id(password, salt, { m, t, p, dkLen: ARGON2_DK_LEN });
    return `$argon2id$v=19$m=${m},t=${t},p=${p}$${toBase64NoPad(salt)}$${toBase64NoPad(derived)}`;
  }

  /**
   * Verifikasi Argon2id PHC maupun hash scrypt lawas (migrasi transparan saat login sukses).
   */
  verifyPassword(password: string, combinedHash: string): boolean {
    try {
      if (!combinedHash || typeof combinedHash !== 'string') return false;
      if (combinedHash.startsWith('$argon2id$')) {
        const parts = combinedHash.split('$');
        // ['', 'argon2id', 'v=19', 'm=...,t=...,p=...', '<salt>', '<hash>']
        if (parts.length !== 6 || parts[1] !== 'argon2id') return false;
        const paramMap: Record<string, number> = {};
        for (const kv of parts[3].split(',')) {
          const [k, v] = kv.split('=');
          if (k && v) paramMap[k] = Number(v);
        }
        const m = paramMap.m;
        const t = paramMap.t;
        const p = paramMap.p;
        if (!Number.isFinite(m) || !Number.isFinite(t) || !Number.isFinite(p) || m < 1024 || t < 1 || p < 1) {
          return false;
        }
        const salt = fromBase64NoPad(parts[4]);
        const expected = fromBase64NoPad(parts[5]);
        if (salt.length < 8 || expected.length < 16) return false;
        const derived = Buffer.from(argon2id(password, salt, { m, t, p, dkLen: expected.length }));
        if (derived.length !== expected.length) return false;
        return timingSafeEqual(derived, expected);
      }

      // Jalur kompatibilitas scrypt lama (`saltHex:hashHex`)
      const [salt, originalHash] = combinedHash.split(':');
      if (!salt || !originalHash) return false;
      const hash = scryptSync(password, salt, 64).toString('hex');
      const a = Buffer.from(hash, 'hex');
      const b = Buffer.from(originalHash, 'hex');
      if (a.length !== b.length) return false;
      return timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  /**
   * Mengembalikan true bila hash bukan Argon2id (mis. scrypt lama) atau parameter produksi belum terpenuhi.
   */
  needsRehash(combinedHash: string): boolean {
    if (!combinedHash || !combinedHash.startsWith('$argon2id$')) {
      return true;
    }
    if (process.env.NODE_ENV === 'production') {
      const parts = combinedHash.split('$');
      if (parts.length !== 6) return true;
      const paramMap: Record<string, number> = {};
      for (const kv of parts[3].split(',')) {
        const [k, v] = kv.split('=');
        if (k && v) paramMap[k] = Number(v);
      }
      if ((paramMap.m || 0) < ARGON2_PROD_M || (paramMap.t || 0) < ARGON2_PROD_T) {
        return true;
      }
    }
    return false;
  }

  encryptTotpSecret(plaintextSecret: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.totpEncKey, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decryptTotpSecret(stored: string): string {
    if (!stored.startsWith('enc:v1:')) {
      return stored;
    }
    const parts = stored.split(':');
    if (parts.length !== 5) {
      throw new Error('Format rahasia TOTP terenkripsi tidak valid');
    }
    const iv = Buffer.from(parts[2], 'base64');
    const tag = Buffer.from(parts[3], 'base64');
    const ciphertext = Buffer.from(parts[4], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.totpEncKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  generateTotpSecret(): string {
    // 20 bytes secret base32 encoded
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const bytes = randomBytes(20);
    let secret = '';
    for (let i = 0; i < bytes.length; i++) {
      secret += chars[bytes[i] % 32];
    }
    return secret;
  }

  buildOtpAuthUri(username: string, secret: string, issuer = 'DigitalSignage'): string {
    const label = encodeURIComponent(`${issuer}:${username}`);
    const iss = encodeURIComponent(issuer);
    return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${iss}&algorithm=SHA1&digits=6&period=30`;
  }

  generateRecoveryCodes(count = 10): { codes: string[]; hashes: string[] } {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const codes: string[] = [];
    const hashes: string[] = [];
    for (let i = 0; i < count; i++) {
      const bytes = randomBytes(8);
      let raw = '';
      for (let j = 0; j < 8; j++) {
        raw += alphabet[bytes[j] % alphabet.length];
      }
      const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
      codes.push(formatted);
      hashes.push(hashRecoveryCode(formatted));
    }
    return { codes, hashes };
  }

  generateTotpCode(secretOrEncrypted: string, timestamp = Date.now()): string {
    const secret = this.decryptTotpSecret(secretOrEncrypted);
    const epoch = Math.floor(timestamp / 1000);
    const counter = Math.floor(epoch / 30);
    const buf = Buffer.alloc(8);
    buf.writeBigInt64BE(BigInt(counter), 0);

    const hmac = createHmac('sha1', Buffer.from(secret, 'utf8'));
    hmac.update(buf);
    const digest = hmac.digest();

    const offset = digest[digest.length - 1] & 0xf;
    const code =
      ((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff);

    return (code % 1000000).toString().padStart(6, '0');
  }

  /**
   * Memverifikasi kode TOTP dan mengembalikan nomor step waktu 30 detik yang cocok (atau null).
   */
  verifyTotpStep(secretOrEncrypted: string, inputCode: string, timestamp = Date.now()): number | null {
    const trimmed = String(inputCode || '').trim();
    if (!/^\d{6}$/.test(trimmed)) return null;
    const trimmedBuf = Buffer.from(trimmed, 'utf8');
    // Check previous, current, and next intervals (±30s drift)
    for (const offset of [-30000, 0, 30000]) {
      const candidateTs = timestamp + offset;
      const expected = this.generateTotpCode(secretOrEncrypted, candidateTs);
      const expectedBuf = Buffer.from(expected, 'utf8');
      if (expectedBuf.length === trimmedBuf.length && timingSafeEqual(expectedBuf, trimmedBuf)) {
        return Math.floor(Math.floor(candidateTs / 1000) / 30);
      }
    }
    return null;
  }

  verifyTotp(secretOrEncrypted: string, inputCode: string, timestamp = Date.now()): boolean {
    return this.verifyTotpStep(secretOrEncrypted, inputCode, timestamp) !== null;
  }

  /**
   * SK1-1 / SV-04: Verifikasi TOTP dengan anti-replay per step waktu, atau konsumsi 1 kode pemulihan sekali pakai.
   */
  verifyTotpWithReplayGuard(
    user: User,
    inputCode: string,
    timestamp = Date.now()
  ): { ok: boolean; step?: number; usedRecoveryCode?: boolean } {
    const raw = String(inputCode || '').trim();
    if (!raw) return { ok: false };

    if (user.totp_secret) {
      const matchedStep = this.verifyTotpStep(user.totp_secret, raw, timestamp);
      if (matchedStep !== null) {
        if (typeof user.totp_last_used_step === 'number' && matchedStep <= user.totp_last_used_step) {
          return { ok: false };
        }
        user.totp_last_used_step = matchedStep;
        return { ok: true, step: matchedStep };
      }
    }

    if (Array.isArray(user.totp_recovery_hashes) && user.totp_recovery_hashes.length > 0) {
      const candidateHash = Buffer.from(hashRecoveryCode(raw), 'utf8');
      const idx = user.totp_recovery_hashes.findIndex((stored) => {
        const storedBuf = Buffer.from(String(stored), 'utf8');
        return storedBuf.length === candidateHash.length && timingSafeEqual(storedBuf, candidateHash);
      });
      if (idx >= 0) {
        user.totp_recovery_hashes = user.totp_recovery_hashes.filter((_, i) => i !== idx);
        return { ok: true, usedRecoveryCode: true };
      }
    }

    return { ok: false };
  }

  async createSession(user: User, now = Date.now()): Promise<{ session: Session; csrfToken: string }> {
    const sessionId = randomBytes(32).toString('hex');
    const csrfToken = randomBytes(24).toString('hex');
    const idleTimeoutMs = user.role === 'admin' ? SESSION_ADMIN_IDLE_MS : SESSION_USER_IDLE_MS;
    const session: Session = {
      id: sessionId,
      user_id: user.id,
      csrf_token: csrfToken,
      created_at: now,
      last_activity_at: now,
      idle_timeout_ms: idleTimeoutMs,
      expires_at: now + SESSION_ABSOLUTE_TTL_MS
    };
    await this.db.createSession(session);
    return { session, csrfToken };
  }

  async revokeAllUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    const sessions = await this.db.listSessions();
    let revoked = 0;
    for (const s of sessions) {
      if (s.user_id === userId && (!exceptSessionId || s.id !== exceptSessionId)) {
        await this.db.deleteSession(s.id);
        revoked += 1;
      }
    }
    return revoked;
  }

  hasRole(userRole: UserRole, requiredRole: UserRole): boolean {
    const hierarchy: Record<UserRole, number> = {
      admin: 3,
      contributor: 2,
      user: 1
    };
    return hierarchy[userRole] >= hierarchy[requiredRole];
  }
}
