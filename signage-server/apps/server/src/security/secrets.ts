import { createHash, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Config } from '../config/index.js';

export const DEFAULT_INSECURE_COOKIE_SECRETS = new Set([
  'digital-signage-super-secure-cookie-secret-32-chars-min',
  'change-this-to-a-secure-random-32-chars-string-in-production',
  'super-secret-cookie-key',
  'changeme',
  'secret'
]);

export const DEFAULT_INSECURE_ADMIN_PASSWORDS = new Set([
  'admin123456!',
  'admin123456',
  'admin123',
  'admin',
  'password',
  'password123',
  'password1234',
  '123456789012',
  'qwerty123456',
  'changeme1234',
  'signage123456'
]);

export const PLACEHOLDER_CA_FINGERPRINTS = new Set([
  // SHA-256 of empty string "" (nilai penanda-tempat bawaan)
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'dummy-fingerprint',
  'replace-with-ca-fingerprint'
]);

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;

/**
 * Membaca rahasia dari variabel lingkungan `*_FILE` (Docker secrets / `/etc/signage/secrets/*` `0400`) (SV-14).
 * Setiap pasangan `FOO_FILE=/path/to/secret` akan mengisi nilai `FOO` (di-trim).
 */
export function resolveSecretEnvFiles(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const resolved: NodeJS.ProcessEnv = { ...env };

  for (const [key, rawPath] of Object.entries(env)) {
    if (!key.endsWith('_FILE') || key === '_FILE') continue;
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;

    const targetKey = key.slice(0, -'_FILE'.length);
    const filePath = rawPath.trim();

    try {
      const content = readFileSync(filePath, 'utf-8').trim();
      if (!content) {
        throw new Error(`Berkas rahasia kosong pada ${key}`);
      }
      resolved[targetKey] = content;
    } catch (err: any) {
      throw new Error(
        `[SV-14] Gagal membaca rahasia dari ${key} (${filePath}): ${err?.message || String(err)}`
      );
    }
  }

  return resolved;
}

/**
 * Validasi fail-closed untuk lingkungan produksi (`NODE_ENV=production`) (SV-14 / SF-08 / SEC-T10).
 * Server MENOLAK start bila ada rahasia bawaan, lemah, atau penanda-tempat.
 */
export function validateProductionSecrets(config: Config): void {
  if (config.NODE_ENV !== 'production') {
    return;
  }

  const errors: string[] = [];

  // 1. COOKIE_SECRET: ≥ 32 byte acak, bukan nilai bawaan/placeholder
  const cookieSecret = (config.COOKIE_SECRET || '').trim();
  const cookieSecretLower = cookieSecret.toLowerCase();
  const uniqueCookieChars = new Set(cookieSecret).size;
  if (
    Buffer.byteLength(cookieSecret, 'utf8') < 32 ||
    DEFAULT_INSECURE_COOKIE_SECRETS.has(cookieSecretLower) ||
    cookieSecretLower.includes('change-this') ||
    cookieSecretLower.includes('placeholder') ||
    cookieSecretLower.includes('default') ||
    uniqueCookieChars < 8
  ) {
    errors.push('COOKIE_SECRET wajib berupa nilai acak kuat minimal 32 byte dan bukan nilai bawaan/placeholder');
  }

  // 2. ADMIN_INITIAL_PASSWORD: ≥ 12 karakter, bukan sandi bawaan/umum, tidak sama dengan username
  const adminPass = config.ADMIN_INITIAL_PASSWORD || '';
  const adminPassLower = adminPass.trim().toLowerCase();
  const adminUserLower = (config.ADMIN_INITIAL_USERNAME || '').trim().toLowerCase();
  if (
    adminPass.length < 12 ||
    DEFAULT_INSECURE_ADMIN_PASSWORDS.has(adminPassLower) ||
    (adminUserLower && adminPassLower === adminUserLower)
  ) {
    errors.push(
      'ADMIN_INITIAL_PASSWORD wajib minimal 12 karakter, tidak sama dengan username, dan bukan sandi bawaan (Admin123456!)'
    );
  }

  // 3. ROOT_CA_FINGERPRINT:
  //    - Jika SECURE_CONNECTION=1: wajib SHA-256 64 hex valid, bukan penanda-tempat.
  //    - Jika SECURE_CONNECTION=0 (default LAN HTTP): boleh kosong, namun bila diisi tetap wajib valid & bukan penanda-tempat.
  const caFp = (config.ROOT_CA_FINGERPRINT || '').trim().toLowerCase();
  if (config.SECURE_CONNECTION || caFp.length > 0) {
    if (!SHA256_HEX_REGEX.test(caFp) || PLACEHOLDER_CA_FINGERPRINTS.has(caFp)) {
      errors.push(
        'ROOT_CA_FINGERPRINT wajib berupa sidik jari SHA-256 (64 karakter hex) CA nyata dan bukan penanda-tempat'
      );
    }
  }

  // 4. DATABASE_URL (S1-6): bila diatur di produksi, tolak sandi bawaan/placeholder
  if (config.DATABASE_URL && config.DATABASE_URL.trim()) {
    try {
      const parsedDb = new URL(config.DATABASE_URL.trim());
      const dbPass = decodeURIComponent(parsedDb.password || '').trim().toLowerCase();
      if (
        !dbPass ||
        dbPass === 'signage_secret_pwd' ||
        dbPass === 'postgres' ||
        dbPass === 'password' ||
        dbPass === 'changeme' ||
        dbPass.includes('change-this')
      ) {
        errors.push('DATABASE_URL pada produksi tidak boleh memakai sandi bawaan/lemah (mis. signage_secret_pwd)');
      }
    } catch {
      errors.push('DATABASE_URL pada produksi tidak valid');
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `[SV-14] Boot produksi ditolak karena konfigurasi rahasia tidak aman:\n- ${errors.join('\n- ')}`
    );
  }
}

/**
 * Terapkan `umask 077` pada proses server/worker (SV-15) agar berkas/direktori baru
 * hanya dapat dibaca/ditulis pemilik proses (`0700`/`0600`).
 */
export function applySecureProcessUmask(): number {
  return process.umask(0o077);
}

/**
 * Pastikan direktori ada dan memiliki izin ketat `0700` (SV-15 / SEC-T11).
 */
export function ensureSecureDir(dirPath: string): void {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Abaikan hanya pada sistem berkas non-POSIX yang tidak mendukung chmod
  }
}

/**
 * Tulis berkas sensitif dengan izin ketat `0600` (SV-15 / SEC-T11).
 */
export function writeSecureFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Abaikan hanya pada sistem berkas non-POSIX
  }
}

/**
 * Hash token perangkat dengan SHA-256 hex untuk disimpan di DB/disk (SV-15 / SC-15 / SEC-T11).
 * Token plaintext TIDAK PERNAH disimpan ke `db.json`.
 */
export function hashDeviceToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Verifikasi token perangkat terhadap hash tersimpan dengan perbandingan waktu-konstan (SF-16 / SC-15).
 */
export function verifyDeviceToken(rawToken: string, storedHash?: string | null): boolean {
  if (!rawToken || !storedHash) return false;
  const computed = hashDeviceToken(rawToken);
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(storedHash.trim().toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
