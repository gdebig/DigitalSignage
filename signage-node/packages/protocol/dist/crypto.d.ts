import type { KeyObject } from 'node:crypto';
import type { Manifest } from './types.js';
/**
 * Base64URL encoding without padding (universal for Node.js and Browser)
 */
export declare function base64UrlEncode(buffer: Uint8Array): string;
/**
 * Base64URL decoding (universal for Node.js and Browser)
 */
export declare function base64UrlDecode(str: string): Uint8Array;
/**
 * SHA-256 hex digest (synchronous, universal for Node and Browser)
 */
export declare function hashSha256Hex(data: string | Uint8Array): string;
/**
 * Async SHA-256 hex digest with native Web Crypto API support in browsers
 */
export declare function hashSha256HexAsync(data: string | Uint8Array): Promise<string>;
/**
 * Convert DER ECDSA signature to IEEE P1363 (r || s, 64 bytes)
 */
export declare function derToP1363(derSignature: Uint8Array): Uint8Array;
/**
 * Convert IEEE P1363 (64 bytes) signature to DER
 */
export declare function p1363ToDer(p1363: Uint8Array): Uint8Array;
/**
 * Format string for REST signing according to PROTOCOL_CONTRACT.md §3:
 * METHOD\nPATH\nX-Ts\nX-Nonce\nhex(SHA-256(body))
 */
export declare function formatRestStringToSign(method: string, path: string, ts: number, nonce: string, body?: string | Uint8Array): string;
/**
 * Sign data using ECDSA P-256 SHA-256 and output base64url IEEE P1363 format (64 bytes)
 */
export declare function signP1363(privateKeyPemOrObj: string | KeyObject, data: string | Uint8Array): string;
/**
 * Verify ECDSA P-256 SHA-256 signature in base64url IEEE P1363 format
 */
export declare function verifyP1363(publicKeyPemOrObj: string | KeyObject, data: string | Uint8Array, signatureBase64Url: string): boolean;
/**
 * Sign Manifest according to PROTOCOL_CONTRACT.md §7:
 * ES256 over RFC 8785 canonical JSON of the manifest without `sig`.
 */
export declare function signManifestObject(privateKeyPemOrObj: string | KeyObject, manifestWithoutSig: Omit<Manifest, 'sig'>, kid: string): Manifest;
/**
 * Verify Manifest signature
 */
export declare function verifyManifestObject(publicKeyPemOrObj: string | KeyObject, manifest: Manifest): boolean;
/**
 * Sign Server Command (cmd.*)
 */
export declare function signCommandObject<T extends Record<string, any>>(privateKeyPemOrObj: string | KeyObject, cmdWithoutSig: T, kid: string): T & {
    sig: {
        kid: string;
        alg: 'ES256';
        value: string;
    };
};
/**
 * Verify Server Command signature
 */
export declare function verifyCommandObject(publicKeyPemOrObj: string | KeyObject, cmdWithSig: Record<string, any>): boolean;
//# sourceMappingURL=crypto.d.ts.map