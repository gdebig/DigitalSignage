import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface StoredEnrollmentToken {
  id: string;
  token_hash: string;
  group_id: string | null;
  name_prefix?: string | null;
  max_uses: number;
  uses_count: number;
  expires_at: number;
  revoked_at?: number | null;
  created_by: string;
  created_at: number;
}

export interface CreatedEnrollmentTokenResult {
  id: string;
  token: string;
  group_id: string | null;
  name_prefix?: string | null;
  max_uses: number;
  uses_count: number;
  expires_at: number;
  created_at: number;
}

export interface CreateEnrollmentTokenInput {
  group_id?: string | null;
  name_prefix?: string | null;
  max_uses?: number;
  ttl_minutes?: number;
  created_by: string;
}

function hashEnrollmentToken(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * S2-4: Layanan token enrollment sekali pakai/berumur dengan penyimpanan hash SHA-256 atomik (0600).
 * Plaintext token hanya dikembalikan sekali saat pembuatan dan tidak pernah disimpan ke disk.
 */
export class EnrollmentService {
  private readonly storePath: string;
  private tokens: StoredEnrollmentToken[] = [];

  constructor(private readonly storageDir: string) {
    this.storePath = join(storageDir, 'enrollment-tokens.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.tokens = parsed;
      }
    } catch {
      this.tokens = [];
    }
  }

  private persistToDisk(): void {
    mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.storePath);
  }

  createToken(input: CreateEnrollmentTokenInput): CreatedEnrollmentTokenResult {
    const now = Date.now();
    const maxUses =
      typeof input.max_uses === 'number' && Number.isFinite(input.max_uses)
        ? Math.max(1, Math.min(1000, Math.floor(input.max_uses)))
        : 1;
    const ttlMinutes =
      typeof input.ttl_minutes === 'number' && Number.isFinite(input.ttl_minutes)
        ? Math.max(1, Math.min(43200, Math.floor(input.ttl_minutes)))
        : 60;

    const rawToken = `enr_${randomBytes(24).toString('base64url')}`;
    const record: StoredEnrollmentToken = {
      id: `enr-${randomUUID().slice(0, 12)}`,
      token_hash: hashEnrollmentToken(rawToken),
      group_id: input.group_id ? String(input.group_id).trim() : null,
      name_prefix: input.name_prefix ? String(input.name_prefix).trim().slice(0, 32) : null,
      max_uses: maxUses,
      uses_count: 0,
      expires_at: now + ttlMinutes * 60 * 1000,
      revoked_at: null,
      created_by: input.created_by,
      created_at: now
    };

    this.tokens.push(record);
    this.persistToDisk();

    return {
      id: record.id,
      token: rawToken,
      group_id: record.group_id,
      name_prefix: record.name_prefix,
      max_uses: record.max_uses,
      uses_count: record.uses_count,
      expires_at: record.expires_at,
      created_at: record.created_at
    };
  }

  listTokens(): Array<Omit<StoredEnrollmentToken, 'token_hash'>> {
    return this.tokens.map(({ token_hash: _hash, ...rest }) => rest);
  }

  revokeToken(id: string): boolean {
    const rec = this.tokens.find((t) => t.id === id);
    if (!rec) return false;
    rec.revoked_at = Date.now();
    this.persistToDisk();
    return true;
  }

  consumeToken(rawToken: string, nowMs = Date.now()): {
    valid: boolean;
    reason?: string;
    tokenRecord?: Omit<StoredEnrollmentToken, 'token_hash'>;
  } {
    const cleaned = String(rawToken || '').trim();
    if (!cleaned) {
      return { valid: false, reason: 'empty_token' };
    }
    const candidateHash = hashEnrollmentToken(cleaned);

    let matched: StoredEnrollmentToken | undefined;
    for (const rec of this.tokens) {
      if (constantTimeHexEqual(rec.token_hash, candidateHash)) {
        matched = rec;
        break;
      }
    }

    if (!matched) {
      return { valid: false, reason: 'not_found' };
    }
    if (matched.revoked_at) {
      return { valid: false, reason: 'revoked' };
    }
    if (nowMs > matched.expires_at) {
      return { valid: false, reason: 'expired' };
    }
    if (matched.uses_count >= matched.max_uses) {
      return { valid: false, reason: 'exhausted' };
    }

    matched.uses_count += 1;
    this.persistToDisk();

    const { token_hash: _hash, ...safe } = matched;
    return { valid: true, tokenRecord: safe };
  }
}
