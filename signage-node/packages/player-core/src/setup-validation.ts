import { PIN_MIN_DIGITS } from '@signage/protocol';

export type SetupValidationErrorCode =
  | 'empty_url'
  | 'missing_scheme'
  | 'insecure_scheme'
  | 'invalid_url'
  | 'credentials_in_url'
  | 'missing_ca_fingerprint'
  | 'invalid_ca_fingerprint'
  | 'placeholder_ca_fingerprint'
  | 'empty_node_name'
  | 'weak_pin';

export interface SetupValidationOptions {
  /**
   * DEC-008: Mode koneksi aman node <-> server (`SECURE_CONNECTION=1`).
   * Default `false` (`0`) untuk jaringan LAN lokal (mengizinkan `http://` dengan `ca_fingerprint` opsional,
   * sambil tetap mewajibkan `ca_fingerprint` penuh bila URL memakai `https://`).
   * Jika `true` (`1`), hanya `https://` + `ca_fingerprint` valid yang diterima (ND-04).
   */
  secureConnection?: boolean;
  /**
   * Hanya boleh true pada build pengembangan (`isDevBuild === true`) saat `SIGNAGE_ALLOW_INSECURE=1`.
   * Diabaikan sepenuhnya jika `isDevBuild !== true` ketika `secureConnection === true`.
   */
  allowInsecure?: boolean;
  isDevBuild?: boolean;
  /** Internal: protokol URL hasil parsing agar validasi CA fingerprint tahu apakah `http:` atau `https:`. */
  urlProtocol?: 'http:' | 'https:';
}

export interface SetupInput {
  serverUrl: string;
  caFingerprint: string;
  nodeName: string;
  pin: string;
}

export interface ValidatedSetupInput {
  serverUrl: string;
  caFingerprint: string;
  nodeName: string;
  pin: string;
}

export interface SetupValidationResult {
  ok: boolean;
  value?: ValidatedSetupInput;
  code?: SetupValidationErrorCode;
  error?: string;
}

const PLACEHOLDER_FINGERPRINTS = new Set([
  // SHA-256 of empty string ""
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
]);

const EXPLICIT_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export function isInsecureDevAllowed(opts?: SetupValidationOptions): boolean {
  return opts?.isDevBuild === true && opts?.allowInsecure === true;
}

export function isSecureConnectionRequired(opts?: SetupValidationOptions): boolean {
  return opts?.secureConnection === true;
}

export function normalizeCaFingerprint(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^sha256:/i, '')
    .replace(/[:\s-]/g, '')
    .toLowerCase();
}

export function validateServerUrl(
  rawUrl: string,
  opts?: SetupValidationOptions
): { ok: boolean; normalizedUrl?: string; code?: SetupValidationErrorCode; error?: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'empty_url',
      error: 'URL server wajib diisi (contoh: https://signage.local).'
    };
  }

  // ND-04 / DEC-008: Skema wajib eksplisit (http:// atau https://); JANGAN pernah fallback diam-diam
  if (!EXPLICIT_SCHEME_REGEX.test(trimmed)) {
    return {
      ok: false,
      code: 'missing_scheme',
      error: isSecureConnectionRequired(opts)
        ? 'URL server wajib mencantumkan skema https:// (tanpa fallback http://).'
        : 'URL server wajib mencantumkan skema eksplisit (http:// atau https://).'
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: 'invalid_url',
      error: 'Format URL server tidak valid.'
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  const insecureDev = isInsecureDevAllowed(opts);
  const requireSecure = isSecureConnectionRequired(opts);

  if (protocol === 'http:') {
    if (requireSecure && !insecureDev) {
      return {
        ok: false,
        code: 'insecure_scheme',
        error:
          'Skema http:// ditolak karena SECURE_CONNECTION=1 aktif. Gunakan https:// (atau setel SECURE_CONNECTION=0 untuk LAN HTTP).'
      };
    }
  } else if (protocol !== 'https:') {
    return {
      ok: false,
      code: 'insecure_scheme',
      error: `Skema ${protocol} ditolak. Hanya ${requireSecure ? 'https://' : 'http:// atau https://'} yang diizinkan.`
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'credentials_in_url',
      error: 'URL server tidak boleh memuat kredensial (user:pass@).'
    };
  }

  if (!parsed.hostname || parsed.search || parsed.hash) {
    return {
      ok: false,
      code: 'invalid_url',
      error: 'URL server tidak boleh memuat query string atau fragmen.'
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.origin}${cleanPath}`;
  return { ok: true, normalizedUrl };
}

export function validateCaFingerprint(
  rawFp: string,
  opts?: SetupValidationOptions
): { ok: boolean; normalizedFp?: string; code?: SetupValidationErrorCode; error?: string } {
  const normalized = normalizeCaFingerprint(rawFp);
  if (!normalized) {
    if (isInsecureDevAllowed(opts)) {
      return { ok: true, normalizedFp: '' };
    }
    if (opts?.urlProtocol === 'http:' && !isSecureConnectionRequired(opts)) {
      return { ok: true, normalizedFp: '' };
    }
    return {
      ok: false,
      code: 'missing_ca_fingerprint',
      error: 'Sidik jari Root CA (SHA-256 64 karakter hex) wajib diisi untuk koneksi HTTPS (ND-04).'
    };
  }

  if (!SHA256_HEX_REGEX.test(normalized)) {
    return {
      ok: false,
      code: 'invalid_ca_fingerprint',
      error: 'Format sidik jari Root CA tidak valid; wajib SHA-256 heksadesimal 64 karakter.'
    };
  }

  if (PLACEHOLDER_FINGERPRINTS.has(normalized)) {
    return {
      ok: false,
      code: 'placeholder_ca_fingerprint',
      error: 'Sidik jari Root CA merupakan nilai penanda-tempat dan ditolak.'
    };
  }

  return { ok: true, normalizedFp: normalized };
}

export function validateSetupInput(
  input: SetupInput,
  opts?: SetupValidationOptions
): SetupValidationResult {
  const urlRes = validateServerUrl(input.serverUrl, opts);
  if (!urlRes.ok || !urlRes.normalizedUrl) {
    return { ok: false, code: urlRes.code, error: urlRes.error };
  }

  const urlProtocol = new URL(urlRes.normalizedUrl).protocol.toLowerCase() as 'http:' | 'https:';
  const fpRes = validateCaFingerprint(input.caFingerprint, { ...opts, urlProtocol });
  if (!fpRes.ok || fpRes.normalizedFp === undefined) {
    return { ok: false, code: fpRes.code, error: fpRes.error };
  }

  const nodeName = String(input.nodeName || '').trim();
  if (!nodeName) {
    return {
      ok: false,
      code: 'empty_node_name',
      error: 'Nama layar tidak boleh kosong.'
    };
  }

  const pin = String(input.pin || '').trim();
  if (pin.length < PIN_MIN_DIGITS) {
    return {
      ok: false,
      code: 'weak_pin',
      error: `PIN keamanan minimal ${PIN_MIN_DIGITS} digit.`
    };
  }

  return {
    ok: true,
    value: {
      serverUrl: urlRes.normalizedUrl,
      caFingerprint: fpRes.normalizedFp,
      nodeName,
      pin
    }
  };
}
