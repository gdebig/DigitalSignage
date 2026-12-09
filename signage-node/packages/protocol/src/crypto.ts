import type { KeyObject } from 'node:crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { canonicalizeJson } from './canonical.js';
import type { Manifest } from './types.js';

function getNodeCrypto(): any {
  if (typeof process !== 'undefined') {
    if (typeof (process as any).getBuiltinModule === 'function') {
      return (process as any).getBuiltinModule('node:crypto');
    }
  }
  return null;
}

/**
 * Base64URL encoding without padding (universal for Node.js and Browser)
 */
export function base64UrlEncode(buffer: Uint8Array): string {
  const buf = (globalThis as any).Buffer;
  if (typeof buf !== 'undefined') {
    return buf.from(buffer)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  }
  let binary = '';
  for (let i = 0; i < buffer.byteLength; i++) {
    binary += String.fromCharCode(buffer[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Base64URL decoding (universal for Node.js and Browser)
 */
export function base64UrlDecode(str: string): Uint8Array {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  const buf = (globalThis as any).Buffer;
  if (typeof buf !== 'undefined') {
    return new Uint8Array(buf.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * SHA-256 hex digest (synchronous, universal for Node and Browser)
 */
export function hashSha256Hex(data: string | Uint8Array): string {
  const nodeCrypto = getNodeCrypto();
  if (nodeCrypto?.createHash) {
    const hash = nodeCrypto.createHash('sha256');
    if (typeof data === 'string') {
      hash.update(data, 'utf8');
    } else {
      hash.update(data);
    }
    return hash.digest('hex');
  }
  // Pure JS fallback via @noble/hashes (works in all browsers, workers, non-secure contexts)
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return bytesToHex(sha256(bytes));
}

/**
 * Async SHA-256 hex digest with native Web Crypto API support in browsers
 */
export async function hashSha256HexAsync(data: string | Uint8Array): Promise<string> {
  const nodeCrypto = getNodeCrypto();
  if (nodeCrypto?.createHash) {
    const hash = nodeCrypto.createHash('sha256');
    if (typeof data === 'string') {
      hash.update(data, 'utf8');
    } else {
      hash.update(data);
    }
    return hash.digest('hex');
  }
  if (globalThis.crypto?.subtle?.digest) {
    try {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as BufferSource);
      const arr = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < arr.length; i++) {
        hex += arr[i].toString(16).padStart(2, '0');
      }
      return hex;
    } catch {
      // Fallback if subtle.digest fails
    }
  }
  // Pure JS fallback via @noble/hashes (works in non-secure contexts, LAN HTTP)
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return bytesToHex(sha256(bytes));
}

/**
 * Convert DER ECDSA signature to IEEE P1363 (r || s, 64 bytes)
 */
export function derToP1363(derSignature: Uint8Array): Uint8Array {
  // If already in IEEE P1363 format (64 bytes and does not start with DER sequence 0x30)
  if (derSignature.length === 64 && derSignature[0] !== 0x30) {
    return derSignature;
  }

  // DER format: 0x30 [len] 0x02 [r_len] [r_bytes] 0x02 [s_len] [s_bytes]
  let offset = 0;
  if (derSignature[offset++] !== 0x30) {
    throw new Error('Invalid DER signature: missing sequence tag');
  }
  // sequence length (skip)
  if (derSignature[offset] & 0x80) {
    offset += 1 + (derSignature[offset] & 0x7f);
  } else {
    offset += 1;
  }

  // Parse r
  if (derSignature[offset++] !== 0x02) {
    throw new Error('Invalid DER signature: missing integer tag for r');
  }
  const rLen = derSignature[offset++];
  let rBytes = derSignature.subarray(offset, offset + rLen);
  offset += rLen;

  // Strip leading zero padding if 33 bytes
  if (rBytes.length === 33 && rBytes[0] === 0x00) {
    rBytes = rBytes.subarray(1);
  }

  // Parse s
  if (derSignature[offset++] !== 0x02) {
    throw new Error('Invalid DER signature: missing integer tag for s');
  }
  const sLen = derSignature[offset++];
  let sBytes = derSignature.subarray(offset, offset + sLen);

  if (sBytes.length === 33 && sBytes[0] === 0x00) {
    sBytes = sBytes.subarray(1);
  }

  const p1363 = new Uint8Array(64);
  // Pad r to 32 bytes
  p1363.set(rBytes, 32 - rBytes.length);
  // Pad s to 32 bytes
  p1363.set(sBytes, 64 - sBytes.length);

  return p1363;
}

/**
 * Convert IEEE P1363 (64 bytes) signature to DER
 */
export function p1363ToDer(p1363: Uint8Array): Uint8Array {
  if (p1363.length !== 64) {
    throw new Error('Invalid P1363 signature length; expected 64 bytes');
  }

  let r = p1363.subarray(0, 32);
  let s = p1363.subarray(32, 64);

  // Remove leading zeros, but keep at least 1 byte
  let rStart = 0;
  while (rStart < 31 && r[rStart] === 0) rStart++;
  r = r.subarray(rStart);

  let sStart = 0;
  while (sStart < 31 && s[sStart] === 0) sStart++;
  s = s.subarray(sStart);

  // If high bit is set, add 0x00 prefix to keep integer positive
  const rPad = r[0] & 0x80 ? 1 : 0;
  const sPad = s[0] & 0x80 ? 1 : 0;

  const rLen = r.length + rPad;
  const sLen = s.length + sPad;
  const seqLen = 2 + rLen + 2 + sLen;

  const der = new Uint8Array(2 + seqLen);
  let offset = 0;
  der[offset++] = 0x30;
  der[offset++] = seqLen;

  der[offset++] = 0x02;
  der[offset++] = rLen;
  if (rPad) der[offset++] = 0x00;
  der.set(r, offset);
  offset += r.length;

  der[offset++] = 0x02;
  der[offset++] = sLen;
  if (sPad) der[offset++] = 0x00;
  der.set(s, offset);

  return der;
}

/**
 * Format string for REST signing according to PROTOCOL_CONTRACT.md §3 (v1):
 * METHOD\nPATH\nX-Ts\nX-Nonce\nhex(SHA-256(body))
 */
export function formatRestStringToSign(
  method: string,
  path: string,
  ts: number,
  nonce: string,
  body: string | Uint8Array = ''
): string {
  const bodyHashHex = hashSha256Hex(body);
  return `${method.toUpperCase()}\n${path}\n${ts}\n${nonce}\n${bodyHashHex}`;
}

/**
 * Canonicalize `<PATH>?<QUERY>` for SC-04 v2 signing by sorting query parameters lexically.
 */
export function canonicalizeUrlForSigV2(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx < 0) {
    return rawUrl;
  }
  const path = rawUrl.slice(0, qIdx);
  const rawQuery = rawUrl.slice(qIdx + 1);
  if (!rawQuery) {
    return path;
  }
  const params = new URLSearchParams(rawQuery);
  const pairs: Array<[string, string]> = [];
  params.forEach((value, key) => {
    pairs.push([key, value]);
  });
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const sorted = new URLSearchParams();
  for (const [k, v] of pairs) {
    sorted.append(k, v);
  }
  const qs = sorted.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * Format string for REST signing v2 according to SECURITY_PROTOCOL.md SC-04 (`X-Sig-Ver: 2`):
 * SIGv2\n<METHOD>\n<PATH>?<QUERY-terurut>\n<X-Device-Id>\n<X-Ts>\n<X-Nonce>\n<hex(SHA-256(raw-body-bytes))>
 */
export function formatRestStringToSignV2(
  method: string,
  rawUrl: string,
  deviceId: string,
  ts: number,
  nonce: string,
  rawBody: string | Uint8Array = ''
): string {
  const canonicalUrl = canonicalizeUrlForSigV2(rawUrl);
  const bodyHashHex = hashSha256Hex(rawBody);
  return `SIGv2\n${method.toUpperCase()}\n${canonicalUrl}\n${deviceId}\n${ts}\n${nonce}\n${bodyHashHex}`;
}

/**
 * Sign data using ECDSA P-256 SHA-256 and output base64url IEEE P1363 format (64 bytes)
 */
export function signP1363(privateKeyPemOrObj: string | KeyObject, data: string | Uint8Array): string {
  const nodeCrypto = getNodeCrypto();
  if (!nodeCrypto?.createSign) {
    throw new Error('signP1363 requires Node.js crypto module');
  }
  const sign = nodeCrypto.createSign('SHA256');
  if (typeof data === 'string') {
    sign.update(data, 'utf8');
  } else {
    sign.update(data);
  }
  const derSignature = sign.sign(privateKeyPemOrObj);
  const p1363 = derToP1363(new Uint8Array(derSignature));
  return base64UrlEncode(p1363);
}

/**
 * Verify ECDSA P-256 SHA-256 signature in base64url IEEE P1363 format
 */
export function verifyP1363(
  publicKeyPemOrObj: string | KeyObject,
  data: string | Uint8Array,
  signatureBase64Url: string
): boolean {
  try {
    const nodeCrypto = getNodeCrypto();
    if (!nodeCrypto?.createVerify) {
      return false;
    }
    const p1363Bytes = base64UrlDecode(signatureBase64Url);
    const derBytes = p1363ToDer(p1363Bytes);

    const verify = nodeCrypto.createVerify('SHA256');
    if (typeof data === 'string') {
      verify.update(data, 'utf8');
    } else {
      verify.update(data);
    }
    return verify.verify(publicKeyPemOrObj, derBytes);
  } catch {
    return false;
  }
}

/**
 * Sign Manifest according to PROTOCOL_CONTRACT.md §7:
 * ES256 over RFC 8785 canonical JSON of the manifest without `sig`.
 */
export function signManifestObject(
  privateKeyPemOrObj: string | KeyObject,
  manifestWithoutSig: Omit<Manifest, 'sig'>,
  kid: string
): Manifest {
  const canonical = canonicalizeJson(manifestWithoutSig);
  const sigValue = signP1363(privateKeyPemOrObj, canonical);

  return {
    ...manifestWithoutSig,
    sig: {
      kid,
      alg: 'ES256',
      value: sigValue
    }
  };
}

/**
 * Verify Manifest signature
 */
export function verifyManifestObject(
  publicKeyPemOrObj: string | KeyObject,
  manifest: Manifest
): boolean {
  if (!manifest.sig || manifest.sig.alg !== 'ES256') {
    return false;
  }
  const { sig, ...manifestWithoutSig } = manifest;
  const canonical = canonicalizeJson(manifestWithoutSig);
  return verifyP1363(publicKeyPemOrObj, canonical, sig.value);
}

/**
 * Sign Server Command (cmd.*)
 */
export function signCommandObject<T extends Record<string, any>>(
  privateKeyPemOrObj: string | KeyObject,
  cmdWithoutSig: T,
  kid: string
): T & { sig: { kid: string; alg: 'ES256'; value: string } } {
  const canonical = canonicalizeJson(cmdWithoutSig);
  const sigValue = signP1363(privateKeyPemOrObj, canonical);

  return {
    ...cmdWithoutSig,
    sig: {
      kid,
      alg: 'ES256',
      value: sigValue
    }
  };
}

/**
 * Verify Server Command signature
 */
export function verifyCommandObject(
  publicKeyPemOrObj: string | KeyObject,
  cmdWithSig: Record<string, any>
): boolean {
  if (!cmdWithSig.sig || cmdWithSig.sig.alg !== 'ES256' || typeof cmdWithSig.sig.value !== 'string') {
    return false;
  }
  const { sig, ...cmdWithoutSig } = cmdWithSig;
  const canonical = canonicalizeJson(cmdWithoutSig);
  return verifyP1363(publicKeyPemOrObj, canonical, sig.value);
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * SC-17: Sidik jari 4 karakter Base32 dari SHA-256(public_key_jwk kanonik RFC 8785).
 * Ditampilkan identik di layar node dan CMS untuk diverifikasi Admin sebelum menekan "Pasangkan".
 */
export function computeDeviceKeyFingerprint(publicKeyJwk: Record<string, any>): string {
  const canonical = canonicalizeJson(publicKeyJwk);
  const digestHex = hashSha256Hex(canonical);
  // 20 bit pertama (5 hex char = 20 bit -> tepat 4 karakter Base32)
  const first20Bits = parseInt(digestHex.slice(0, 5), 16);
  let out = '';
  for (let shift = 15; shift >= 0; shift -= 5) {
    out += BASE32_ALPHABET[(first20Bits >> shift) & 0x1f];
  }
  return out;
}
