import { canonicalizeJson, hashSha256Hex } from '@signage/protocol';
import type { AuditRecord } from '../db/types.js';

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

const SENSITIVE_KEY_PATTERN =
  /^(?:password|new_password|current_password|password_hash|secret|cookie_secret|secrets_key|totp_secret|totp_code|recovery_code|recovery_codes|token|device_token|new_token|raw_token|poll_token|qr_token|enrollment_token|csrf_token|authorization|cookie|set-cookie|private_key|privatekey|x-sig|sig)$/i;

const SENSITIVE_STRING_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bDevice\s+[A-Za-z0-9._~+/-]+/gi, replacement: 'Device [REDACTED]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/-]+/gi, replacement: 'Bearer [REDACTED]' },
  { re: /\bPoll\s+[A-Za-z0-9._~+/-]+/gi, replacement: 'Poll [REDACTED]' },
  { re: /\bdev_tok_[A-Za-z0-9_-]{8,}/g, replacement: 'dev_tok_[REDACTED]' },
  { re: /\b__Host-session=[A-Za-z0-9._-]+/gi, replacement: '__Host-session=[REDACTED]' },
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]'
  }
];

function redactString(input: string): string {
  let out = input;
  for (const { re, replacement } of SENSITIVE_STRING_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/**
 * SV-22: Redaksi otomatis seluruh rahasia (sandi, token, cookie, TOTP secret, kunci privat)
 * pada objek log terstruktur maupun `audit.details` secara rekursif.
 */
export function redactSecrets<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value) as unknown as T;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, depth + 1)) as unknown as T;
  }
  const result: Record<string, any> = {};
  for (const [key, val] of Object.entries(value as Record<string, any>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = redactSecrets(val, depth + 1);
    }
  }
  return result as T;
}

/**
 * SV-20 / SEC-T12: Hitung hash SHA-256 kanonik untuk satu entri audit terhubung dengan `prev_hash`.
 */
export function computeAuditEntryHash(
  record: Omit<AuditRecord, 'entry_hash' | 'prev_hash'>,
  prevHash: string
): string {
  const canonical = canonicalizeJson({
    id: record.id,
    user_id: record.user_id,
    action: record.action,
    target_type: record.target_type,
    target_id: record.target_id,
    details: record.details ?? {},
    ts: record.ts,
    prev_hash: prevHash
  });
  return hashSha256Hex(canonical);
}

/**
 * SV-20 + SV-22: Redaksi detail sensitif lalu segel entri audit dengan `prev_hash` & `entry_hash`.
 */
export function sealAuditRecord(record: AuditRecord, previousEntryHash?: string | null): AuditRecord {
  const prevHash = previousEntryHash && /^[0-9a-f]{64}$/i.test(previousEntryHash)
    ? previousEntryHash
    : GENESIS_AUDIT_HASH;
  const sanitizedDetails = redactSecrets(record.details ?? {});
  const base: Omit<AuditRecord, 'entry_hash' | 'prev_hash'> = {
    id: record.id,
    user_id: record.user_id,
    action: record.action,
    target_type: record.target_type,
    target_id: record.target_id,
    details: sanitizedDetails,
    ts: record.ts
  };
  const entryHash = computeAuditEntryHash(base, prevHash);
  return {
    ...base,
    prev_hash: prevHash,
    entry_hash: entryHash
  };
}

export interface AuditChainVerificationResult {
  ok: boolean;
  total: number;
  brokenIndex?: number;
  brokenId?: string;
  reason?: string;
}

/**
 * SV-20 / SEC-T12: Verifikasi integritas seluruh rantai hash `audit_log`.
 * Mengubah, menghapus, atau menyisipkan 1 baris pun akan segera terdeteksi.
 */
export function verifyAuditChain(records: AuditRecord[]): AuditChainVerificationResult {
  let expectedPrev = GENESIS_AUDIT_HASH;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec.prev_hash || !rec.entry_hash) {
      return {
        ok: false,
        total: records.length,
        brokenIndex: i,
        brokenId: rec.id,
        reason: 'Entri audit tidak memiliki prev_hash atau entry_hash'
      };
    }
    if (rec.prev_hash !== expectedPrev) {
      return {
        ok: false,
        total: records.length,
        brokenIndex: i,
        brokenId: rec.id,
        reason: 'prev_hash tidak cocok dengan entri sebelumnya (indikasi penghapusan/penyisipan)'
      };
    }
    const recomputed = computeAuditEntryHash(rec, expectedPrev);
    if (rec.entry_hash !== recomputed) {
      return {
        ok: false,
        total: records.length,
        brokenIndex: i,
        brokenId: rec.id,
        reason: 'entry_hash tidak cocok (indikasi modifikasi isi baris audit)'
      };
    }
    expectedPrev = rec.entry_hash;
  }
  return { ok: true, total: records.length };
}
