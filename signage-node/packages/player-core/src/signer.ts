import { p256 } from '@noble/curves/nist.js';
import {
  base64UrlDecode,
  canonicalizeJson,
  computeDeviceKeyFingerprint,
  formatRestStringToSign,
  formatRestStringToSignV2,
  type Manifest,
  type SigningKeyInfo
} from '@signage/protocol';
import type { KeyStoreAdapter, StorageAdapter } from './adapters.js';
import type { ClockManager } from './clock.js';

const PINNED_KEYS_STORAGE_KEY = 'pinned_server_signing_keys';
const EXECUTED_COMMANDS_STORAGE_KEY = 'executed_command_ids';
const LAST_SERIAL_STORAGE_KEY = 'last_manifest_serial';
const MAX_EXECUTED_COMMAND_IDS = 1000;

function generateNonce(): string {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return `n-${Date.now()}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  return `n-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
}

function jwkToUncompressedP256Point(jwk: JsonWebKey): Uint8Array | null {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    return null;
  }
  try {
    const x = base64UrlDecode(jwk.x);
    const y = base64UrlDecode(jwk.y);
    if (x.length === 0 || x.length > 32 || y.length === 0 || y.length > 32) {
      return null;
    }
    const point = new Uint8Array(65);
    point[0] = 0x04;
    point.set(x, 1 + (32 - x.length));
    point.set(y, 33 + (32 - y.length));
    return point;
  } catch {
    return null;
  }
}

/**
 * N1-5 / ND-05: Verifikasi ES256 (ECDSA P-256 + SHA-256, IEEE P1363 64 byte base64url) secara nyata
 * dan sinkron di seluruh lingkungan (Node.js, browser secure, maupun browser non-secure/HTTP)
 * melalui `@noble/curves` dengan `{ lowS: false }` (kompatibel penuh dengan RFC 7515 / OpenSSL / WebCrypto).
 */
export function verifyEs256JwkSync(
  jwk: JsonWebKey,
  message: string | Uint8Array,
  signatureBase64Url: string
): boolean {
  if (!signatureBase64Url || typeof signatureBase64Url !== 'string') {
    return false;
  }
  const pubPoint = jwkToUncompressedP256Point(jwk);
  if (!pubPoint) {
    return false;
  }
  try {
    const sigBytes = base64UrlDecode(signatureBase64Url);
    if (sigBytes.length !== 64) {
      return false;
    }
    const msgBytes = typeof message === 'string' ? new TextEncoder().encode(message) : message;
    return p256.verify(sigBytes, msgBytes, pubPoint, { lowS: false });
  } catch {
    return false;
  }
}

/**
 * N1-5 / ND-05: Verifikasi ES256 asinkron menggunakan WebCrypto API bila tersedia,
 * dengan fallback nyata ke `@noble/curves` (`verifyEs256JwkSync`) pada konteks non-aman.
 */
export async function verifyEs256JwkAsync(
  jwk: JsonWebKey,
  message: string | Uint8Array,
  signatureBase64Url: string
): Promise<boolean> {
  if (!signatureBase64Url || typeof signatureBase64Url !== 'string') {
    return false;
  }
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle?.importKey) {
    try {
      const sigBytes = base64UrlDecode(signatureBase64Url);
      if (sigBytes.length !== 64) {
        return false;
      }
      const msgBytes = typeof message === 'string' ? new TextEncoder().encode(message) : message;
      const publicJwk: JsonWebKey = {
        kty: 'EC',
        crv: 'P-256',
        x: jwk.x,
        y: jwk.y,
        ext: true
      };
      const cryptoKey = await globalThis.crypto.subtle.importKey(
        'jwk',
        publicJwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
      return await globalThis.crypto.subtle.verify(
        { name: 'ECDSA', hash: { name: 'SHA-256' } },
        cryptoKey,
        sigBytes as BufferSource,
        msgBytes as BufferSource
      );
    } catch {
      // Jatuh ke implementasi nyata @noble/curves bila WebCrypto tidak tersedia/gagal
    }
  }
  return verifyEs256JwkSync(jwk, message, signatureBase64Url);
}

export class SignerManager {
  private serverKeys = new Map<string, SigningKeyInfo>();
  private executedCommandIds: string[] = [];
  private executedCommandSet = new Set<string>();
  private lastManifestSerial: number | null = null;
  private sigVersion: 1 | 2 = 2;

  constructor(
    private keyStore: KeyStoreAdapter,
    private clock: ClockManager,
    private deviceId: string,
    private deviceToken: string,
    private storage?: StorageAdapter,
    private expectedScreenId?: string
  ) {}

  setSigVersion(version: 1 | 2) {
    this.sigVersion = version;
  }

  getSigVersion(): 1 | 2 {
    return this.sigVersion;
  }

  setDeviceToken(token: string) {
    if (typeof token === 'string' && token.length > 0) {
      this.deviceToken = token;
    }
  }

  async getKeyFingerprint(): Promise<string> {
    const pubJwk = await this.keyStore.getPublicKeyJwk();
    return computeDeviceKeyFingerprint(pubJwk as Record<string, any>);
  }

  setExpectedScreenId(screenId: string | undefined) {
    this.expectedScreenId = screenId;
  }

  /**
   * Menetapkan kunci awal dari konfigurasi pairing / test tanpa menimpa `kid` yang sudah ter-pin dengan JWK berbeda.
   */
  setServerSigningKeys(keys: SigningKeyInfo[]) {
    for (const k of keys) {
      if (!k || typeof k.kid !== 'string' || !k.kid || !k.jwk) continue;
      if (!this.serverKeys.has(k.kid)) {
        this.serverKeys.set(k.kid, { kid: k.kid, jwk: k.jwk });
      }
    }
  }

  getPinnedServerSigningKeys(): SigningKeyInfo[] {
    return Array.from(this.serverKeys.values());
  }

  /**
   * N1-5 / SC-19: Mem-pin kunci penandatangan server hasil pairing ke penyimpanan persisten.
   */
  async pinServerSigningKeys(keys: SigningKeyInfo[], storage?: StorageAdapter): Promise<void> {
    const targetStorage = storage ?? this.storage;
    this.setServerSigningKeys(keys);
    if (targetStorage) {
      await targetStorage.setItem(
        PINNED_KEYS_STORAGE_KEY,
        JSON.stringify(this.getPinnedServerSigningKeys())
      );
    }
  }

  /**
   * Memuat kunci ter-pin, serial manifest terakhir, dan daftar command_id tereksekusi dari penyimpanan.
   */
  async loadPinnedKeys(storage?: StorageAdapter): Promise<void> {
    const targetStorage = storage ?? this.storage;
    if (!targetStorage) return;

    try {
      const rawKeys = await targetStorage.getItem(PINNED_KEYS_STORAGE_KEY);
      if (rawKeys) {
        const parsed = JSON.parse(rawKeys);
        if (Array.isArray(parsed)) {
          this.setServerSigningKeys(parsed as SigningKeyInfo[]);
        }
      }
    } catch {
      // abaikan JSON korup
    }

    try {
      const rawSerial = await targetStorage.getItem(LAST_SERIAL_STORAGE_KEY);
      if (rawSerial !== null) {
        const n = Number(rawSerial);
        if (Number.isSafeInteger(n) && n >= 0) {
          this.lastManifestSerial = n;
        }
      }
    } catch {
      // abaikan
    }

    try {
      const rawCmds = await targetStorage.getItem(EXECUTED_COMMANDS_STORAGE_KEY);
      if (rawCmds) {
        const parsed = JSON.parse(rawCmds);
        if (Array.isArray(parsed)) {
          this.executedCommandIds = parsed.map(String).slice(-MAX_EXECUTED_COMMAND_IDS);
          this.executedCommandSet = new Set(this.executedCommandIds);
        }
      }
    } catch {
      // abaikan
    }
  }

  private persistPinnedKeysBestEffort(): void {
    if (!this.storage) return;
    void this.storage
      .setItem(PINNED_KEYS_STORAGE_KEY, JSON.stringify(this.getPinnedServerSigningKeys()))
      .catch(() => {});
  }

  private persistExecutedCommandsBestEffort(): void {
    if (!this.storage) return;
    void this.storage
      .setItem(EXECUTED_COMMANDS_STORAGE_KEY, JSON.stringify(this.executedCommandIds))
      .catch(() => {});
  }

  private persistLastSerialBestEffort(): void {
    if (!this.storage || this.lastManifestSerial === null) return;
    void this.storage
      .setItem(LAST_SERIAL_STORAGE_KEY, String(this.lastManifestSerial))
      .catch(() => {});
  }

  async buildSignedRestHeaders(
    method: string,
    path: string,
    body: string | Uint8Array = ''
  ): Promise<Record<string, string>> {
    const tsSec = this.clock.getCorrectedTimeSec();
    const nonce = generateNonce();
    if (this.sigVersion === 2) {
      const stringToSign = formatRestStringToSignV2(method, path, this.deviceId, tsSec, nonce, body);
      const sig = await this.keyStore.signP1363(stringToSign);
      return {
        Authorization: `Device ${this.deviceToken}`,
        'X-Device-Id': this.deviceId,
        'X-Ts': tsSec.toString(),
        'X-Nonce': nonce,
        'X-Sig-Ver': '2',
        'X-Sig': sig
      };
    }

    const stringToSign = formatRestStringToSign(method, path, tsSec, nonce, body);
    const sig = await this.keyStore.signP1363(stringToSign);

    return {
      Authorization: `Device ${this.deviceToken}`,
      'X-Device-Id': this.deviceId,
      'X-Ts': tsSec.toString(),
      'X-Nonce': nonce,
      'X-Sig': sig
    };
  }

  /**
   * N1-5 / ND-05 / SC-07 / SC-19:
   * - Verifikasi ES256 nyata atas JSON kanonik RFC 8785 tanpa `sig` di SEMUA mode (tanpa `return true`).
   * - Hanya menerima `manifest.sig.kid` yang sudah ada di store kunci ter-pin.
   * - Hanya menambahkan kunci baru dari `manifest.keys` SETELAH manifest lolos verifikasi kunci tepercaya.
   * - Menegakkan `screen_id` (bila dikonfigurasi) dan `serial` monoton (cegah rollback).
   */
  verifyServerManifest(manifest: Manifest): boolean {
    if (
      !manifest ||
      !manifest.sig ||
      manifest.sig.alg !== 'ES256' ||
      typeof manifest.sig.kid !== 'string' ||
      !manifest.sig.kid ||
      typeof manifest.sig.value !== 'string' ||
      !manifest.sig.value
    ) {
      return false;
    }

    const trustedKey = this.serverKeys.get(manifest.sig.kid);
    if (!trustedKey) {
      return false;
    }

    const { sig, ...manifestWithoutSig } = manifest;
    const canonical = canonicalizeJson(manifestWithoutSig);
    const isValid = verifyEs256JwkSync(trustedKey.jwk, canonical, sig.value);
    if (!isValid) {
      return false;
    }

    // SC-07: verifikasi audiens screen_id (bila tersedia)
    const manifestAny = manifest as Record<string, any>;
    if (
      this.expectedScreenId &&
      typeof manifestAny.screen_id === 'string' &&
      manifestAny.screen_id !== this.expectedScreenId
    ) {
      return false;
    }

    // SC-07: tolak serial lebih lama dari serial aktif (cegah rollback), kecuali rollback_to bertanda tangan
    if (typeof manifestAny.serial === 'number' && Number.isFinite(manifestAny.serial)) {
      if (
        this.lastManifestSerial !== null &&
        manifestAny.serial < this.lastManifestSerial &&
        !manifestAny.rollback_to
      ) {
        return false;
      }
      this.lastManifestSerial = manifestAny.serial;
      this.persistLastSerialBestEffort();
    }

    // SC-19: rotasi kunci — hanya tambah kid BARU yang diumumkan dalam manifest bertanda tangan kunci tepercaya
    if (Array.isArray(manifest.keys) && manifest.keys.length > 0) {
      let added = false;
      for (const k of manifest.keys) {
        if (k && typeof k.kid === 'string' && k.kid && k.jwk && !this.serverKeys.has(k.kid)) {
          this.serverKeys.set(k.kid, { kid: k.kid, jwk: k.jwk });
          added = true;
        }
      }
      if (added) {
        this.persistPinnedKeysBestEffort();
      }
    }

    return isValid;
  }

  /**
   * N1-5 / ND-05 / SC-08:
   * - Verifikasi ES256 nyata atas JSON kanonik RFC 8785 tanpa `sig` menggunakan kunci ter-pin.
   * - Menolak audiens `device_id` salah, `expires_at` kedaluwarsa, dan `command_id` yang sudah pernah dieksekusi.
   */
  verifyServerCommand(cmdWithSig: Record<string, any>): boolean {
    if (
      !cmdWithSig ||
      !cmdWithSig.sig ||
      cmdWithSig.sig.alg !== 'ES256' ||
      typeof cmdWithSig.sig.kid !== 'string' ||
      !cmdWithSig.sig.kid ||
      typeof cmdWithSig.sig.value !== 'string' ||
      !cmdWithSig.sig.value
    ) {
      return false;
    }

    const trustedKey = this.serverKeys.get(cmdWithSig.sig.kid);
    if (!trustedKey) {
      return false;
    }

    const { sig, ...cmdWithoutSig } = cmdWithSig;
    const canonical = canonicalizeJson(cmdWithoutSig);
    const isValid = verifyEs256JwkSync(trustedKey.jwk, canonical, sig.value);
    if (!isValid) {
      return false;
    }

    // SC-08: verifikasi audiens device_id bila disertakan
    if (
      typeof cmdWithoutSig.device_id === 'string' &&
      cmdWithoutSig.device_id.length > 0 &&
      cmdWithoutSig.device_id !== this.deviceId
    ) {
      return false;
    }

    // SC-08: verifikasi kedaluwarsa expires_at (ms atau detik epoch)
    if (typeof cmdWithoutSig.expires_at === 'number' && Number.isFinite(cmdWithoutSig.expires_at)) {
      const expiresMs =
        cmdWithoutSig.expires_at >= 1_000_000_000_000
          ? cmdWithoutSig.expires_at
          : cmdWithoutSig.expires_at * 1000;
      if (this.clock.getCorrectedTimeMs() > expiresMs) {
        return false;
      }
    }

    // SC-08: anti-replay command_id (persisten hingga 1000 terakhir)
    if (typeof cmdWithoutSig.command_id === 'string' && cmdWithoutSig.command_id.length > 0) {
      if (this.executedCommandSet.has(cmdWithoutSig.command_id)) {
        return false;
      }
      this.executedCommandSet.add(cmdWithoutSig.command_id);
      this.executedCommandIds.push(cmdWithoutSig.command_id);
      if (this.executedCommandIds.length > MAX_EXECUTED_COMMAND_IDS) {
        const evicted = this.executedCommandIds.shift();
        if (evicted) this.executedCommandSet.delete(evicted);
      }
      this.persistExecutedCommandsBestEffort();
    }

    return isValid;
  }
}
