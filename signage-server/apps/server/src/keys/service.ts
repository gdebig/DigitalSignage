import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes
} from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import {
  signManifestObject,
  signCommandObject,
  type Manifest,
  type SigningKeyInfo
} from '@signage/protocol';
import { safeJoin } from '../security/safe-join.js';
import { ensureSecureDir, writeSecureFile } from '../security/secrets.js';

export type SigningKeyStatus = 'active' | 'next' | 'retired' | 'revoked';

interface PersistedKeyEntry {
  kid: string;
  enc_private: string;
  publicKeyPem: string;
  jwk: any;
  status: SigningKeyStatus;
  createdAt: number;
  overlapUntil?: number | null;
}

interface PersistedKeyRing {
  version: 2;
  keys: PersistedKeyEntry[];
}

interface RuntimeKeyEntry {
  kid: string;
  privateKeyPem: string;
  publicKeyPem: string;
  jwk: any;
  status: SigningKeyStatus;
  createdAt: number;
  overlapUntil?: number | null;
}

export interface SigningKeyPublicMetadata {
  kid: string;
  status: SigningKeyStatus;
  created_at: number;
  overlap_until: number | null;
  jwk: any;
}

const LEGACY_DEV_WRAPPING_SECRETS = [
  'digital-signage-super-secure-cookie-secret-32-chars-min',
  'change-this-to-a-secure-random-32-chars-string-in-production',
  'signage-dev-ephemeral-signing-key-wrap'
];

function deriveWrappingKey(secret?: string): Buffer {
  const ikm = Buffer.from(
    secret && secret.trim() ? secret.trim() : 'signage-dev-ephemeral-signing-key-wrap',
    'utf8'
  );
  return Buffer.from(
    hkdfSync(
      'sha256',
      ikm,
      Buffer.from('signage-signing-key-salt-v1', 'utf8'),
      Buffer.from('signing-key-aes256gcm', 'utf8'),
      32
    )
  );
}

function encryptPrivatePem(pem: string, wrapKey: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wrapKey, iv);
  const ct = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

function decryptPrivatePem(enc: string, wrapKey: Buffer): string {
  if (!enc.startsWith('enc:v1:')) {
    throw new Error('Format kunci privat terenkripsi tidak valid');
  }
  const parts = enc.split(':');
  if (parts.length !== 5) {
    throw new Error('Struktur enc:v1 kunci privat tidak valid');
  }
  const iv = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const ct = Buffer.from(parts[4], 'base64');
  const decipher = createDecipheriv('aes-256-gcm', wrapKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function generateEs256Entry(status: SigningKeyStatus, overlapUntil?: number | null): RuntimeKeyEntry {
  const kid = `srv-key-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const keys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const jwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });
  return {
    kid,
    privateKeyPem: keys.privateKey,
    publicKeyPem: keys.publicKey,
    jwk,
    status,
    createdAt: Date.now(),
    overlapUntil: overlapUntil ?? null
  };
}

/**
 * SC-19 / SC-20: Pengelola kunci penandatangan server ES256:
 * - Enkripsi kunci privat saat diam (AES-256-GCM + HKDF-SHA256, izin 0600, nol plaintext PEM di disk)
 * - Rotasi tumpang-tindih ≥ 30 hari (`stageKeyRotation` -> `promoteStagedKey`)
 * - Prosedur kompromi darurat (`compromiseRotate`)
 */
export class KeyService {
  private readonly storageDir?: string;
  private readonly keyFile: string | null;
  private readonly wrapKey: Buffer;
  private entries: RuntimeKeyEntry[] = [];

  constructor(storageDir?: string, wrappingSecret?: string) {
    this.storageDir = storageDir;
    this.keyFile = storageDir ? safeJoin(storageDir, 'signing-key.json') : null;
    this.wrapKey = deriveWrappingKey(wrappingSecret);

    if (this.keyFile && existsSync(this.keyFile)) {
      try {
        chmodSync(this.keyFile, 0o600);
      } catch {
        // Abaikan pada FS non-POSIX
      }
      const raw = readFileSync(this.keyFile, 'utf-8');
      const parsed = JSON.parse(raw);

      if (parsed && parsed.version === 2 && Array.isArray(parsed.keys) && parsed.keys.length > 0) {
        const tryDecryptAll = (wrapKey: Buffer): RuntimeKeyEntry[] =>
          parsed.keys.map((k: PersistedKeyEntry) => ({
            kid: k.kid,
            privateKeyPem: decryptPrivatePem(k.enc_private, wrapKey),
            publicKeyPem: k.publicKeyPem,
            jwk: k.jwk,
            status: k.status,
            createdAt: k.createdAt,
            overlapUntil: k.overlapUntil ?? null
          }));

        try {
          this.entries = tryDecryptAll(this.wrapKey);
        } catch (primaryErr) {
          // Migrasi satu kali secara transparan bila signing-key.json sebelumnya dibuat
          // menggunakan kunci dev bawaan (mis. sebelum user mengganti COOKIE_SECRET/SECRETS_KEY untuk produksi).
          // Kunci produksi kustom yang tidak cocok TETAP ditolak (fail-closed).
          const trimmedSecret = (wrappingSecret || '').trim();
          const isCurrentStrongCustom =
            trimmedSecret.length > 0 && !LEGACY_DEV_WRAPPING_SECRETS.includes(trimmedSecret);

          let migrated: RuntimeKeyEntry[] | null = null;
          if (isCurrentStrongCustom) {
            for (const legacySecret of LEGACY_DEV_WRAPPING_SECRETS) {
              try {
                migrated = tryDecryptAll(deriveWrappingKey(legacySecret));
                break;
              } catch {
                // Coba kandidat kunci dev bawaan berikutnya
              }
            }
          }

          if (migrated) {
            this.entries = migrated;
            this.persist();
            console.warn(
              `[KeyService] ${this.keyFile} berhasil dimigrasi (re-encrypt) dari kunci dev bawaan ke SECRETS_KEY/COOKIE_SECRET baru.`
            );
          } else {
            const detail = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
            throw new Error(
              `[KeyService] Gagal mendekripsi ${this.keyFile} (${detail}). ` +
                `Nilai SECRETS_KEY/COOKIE_SECRET saat ini berbeda dari kunci yang digunakan saat signing-key.json dibuat. ` +
                `Gunakan kembali SECRETS_KEY/COOKIE_SECRET lama, atau hapus ${this.keyFile} jika belum ada node produksi yang ter-pairing agar kunci baru dibuat ulang.`
            );
          }
        }
        if (!this.entries.some((e) => e.status === 'active')) {
          throw new Error('Tidak ada kunci penandatangan aktif di signing-key.json');
        }
        return;
      }

      // Migrasi transparan berkas signing-key.json v1 (plaintext) -> v2 (AES-256-GCM terenkripsi)
      if (parsed && parsed.kid && parsed.privateKeyPem && parsed.publicKeyPem && parsed.jwk) {
        this.entries = [
          {
            kid: parsed.kid,
            privateKeyPem: parsed.privateKeyPem,
            publicKeyPem: parsed.publicKeyPem,
            jwk: parsed.jwk,
            status: 'active',
            createdAt: parsed.createdAt || Date.now(),
            overlapUntil: null
          }
        ];
        this.persist();
        return;
      }

      throw new Error('Format berkas signing-key.json tidak dikenali');
    }

    this.entries = [generateEs256Entry('active')];
    this.persist();
  }

  private persist(): void {
    if (!this.storageDir || !this.keyFile) return;
    ensureSecureDir(this.storageDir);
    const payload: PersistedKeyRing = {
      version: 2,
      keys: this.entries.map((e) => ({
        kid: e.kid,
        enc_private: encryptPrivatePem(e.privateKeyPem, this.wrapKey),
        publicKeyPem: e.publicKeyPem,
        jwk: e.jwk,
        status: e.status,
        createdAt: e.createdAt,
        overlapUntil: e.overlapUntil ?? null
      }))
    };
    writeSecureFile(this.keyFile, JSON.stringify(payload, null, 2));
  }

  private getActiveEntry(): RuntimeKeyEntry {
    const active = this.entries.find((e) => e.status === 'active');
    if (!active) {
      throw new Error('Tidak ada kunci penandatangan aktif');
    }
    return active;
  }

  getKeyInfo(): SigningKeyInfo {
    const active = this.getActiveEntry();
    return {
      kid: active.kid,
      jwk: active.jwk
    };
  }

  /**
   * Mengembalikan semua kunci publik non-revoked yang diumumkan pada `manifest.keys`
   * (active + next yang sedang staged + retired yang masih dalam masa tumpang-tindih).
   */
  getPublishedKeys(now = Date.now()): SigningKeyInfo[] {
    return this.entries
      .filter((e) => {
        if (e.status === 'active' || e.status === 'next') return true;
        if (e.status === 'retired') {
          return !e.overlapUntil || e.overlapUntil >= now;
        }
        return false;
      })
      .map((e) => ({ kid: e.kid, jwk: e.jwk }));
  }

  listKeyMetadata(): SigningKeyPublicMetadata[] {
    return this.entries.map((e) => ({
      kid: e.kid,
      status: e.status,
      created_at: e.createdAt,
      overlap_until: e.overlapUntil ?? null,
      jwk: e.jwk
    }));
  }

  getPublicKeyPem(): string {
    return this.getActiveEntry().publicKeyPem;
  }

  /**
   * SC-19 Tahap 1: Siapkan kunci baru (`next`) dengan masa tumpang-tindih ≥ 30 hari.
   * Kunci lama tetap menandatangani manifest sementara kunci baru diumumkan di `manifest.keys`.
   */
  stageKeyRotation(overlapDays = 30): { activeKid: string; stagedKid: string; overlapUntil: number } {
    const safeDays = Math.max(1, Math.floor(overlapDays));
    const overlapUntil = Date.now() + safeDays * 24 * 60 * 60 * 1000;
    // Gantikan kunci 'next' yang belum dipromosikan bila ada
    this.entries = this.entries.filter((e) => e.status !== 'next');
    const nextEntry = generateEs256Entry('next', overlapUntil);
    this.entries.push(nextEntry);
    this.persist();
    return {
      activeKid: this.getActiveEntry().kid,
      stagedKid: nextEntry.kid,
      overlapUntil
    };
  }

  /**
   * SC-19 Tahap 2: Promosikan kunci `next` menjadi `active` dan turunkan kunci lama menjadi `retired`.
   */
  promoteStagedKey(): { previousKid: string; activeKid: string } {
    const staged = this.entries.find((e) => e.status === 'next');
    if (!staged) {
      throw new Error('Tidak ada kunci staged (status=next) untuk dipromosikan');
    }
    const prev = this.getActiveEntry();
    prev.status = 'retired';
    prev.overlapUntil = staged.overlapUntil ?? Date.now() + 30 * 24 * 60 * 60 * 1000;
    staged.status = 'active';
    staged.overlapUntil = null;
    this.persist();
    return { previousKid: prev.kid, activeKid: staged.kid };
  }

  /**
   * SC-20 Prosedur kompromi darurat: cabut seluruh kunci lama & terbitkan kunci segar aktif seketika.
   */
  compromiseRotate(): { revokedKids: string[]; activeKid: string } {
    const revokedKids: string[] = [];
    for (const e of this.entries) {
      if (e.status !== 'revoked') {
        revokedKids.push(e.kid);
        e.status = 'revoked';
        e.overlapUntil = null;
      }
    }
    const fresh = generateEs256Entry('active');
    this.entries.push(fresh);
    this.persist();
    return { revokedKids, activeKid: fresh.kid };
  }

  signManifest(manifestWithoutSig: Omit<Manifest, 'sig'>): Manifest {
    const active = this.getActiveEntry();
    return signManifestObject(active.privateKeyPem, manifestWithoutSig, active.kid);
  }

  signCommand<T extends Record<string, any>>(
    cmdWithoutSig: T
  ): T & { sig: { kid: string; alg: 'ES256'; value: string } } {
    const active = this.getActiveEntry();
    return signCommandObject(active.privateKeyPem, cmdWithoutSig, active.kid);
  }
}
