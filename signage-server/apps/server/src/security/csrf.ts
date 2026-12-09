import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config/index.js';
import type { Session } from '../db/types.js';

export const SESSION_COOKIE_NAME = '__Host-session';
export const LEGACY_DEV_COOKIE_NAME = 'session_id';

const UNSAFE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isUnsafeHttpMethod(method: string): boolean {
  return UNSAFE_HTTP_METHODS.has(method.toUpperCase());
}

/**
 * Mode HTTP lokal untuk pengembangan atau LAN HTTP (`SECURE_CONNECTION=0` + opt-in `ALLOW_INSECURE_DEV_COOKIE=true`).
 * Di mode aman (`SECURE_CONNECTION=1`) dan pengujian (`test`), cookie WAJIB memakai `__Host-session` dengan atribut `Secure`.
 */
export function isInsecureDevCookieEnabled(config: Config): boolean {
  if (config.NODE_ENV === 'test') return false;
  if (config.ALLOW_INSECURE_DEV_COOKIE !== true) return false;
  return config.NODE_ENV === 'development' || config.SECURE_CONNECTION === false;
}

export function getSessionCookieName(config: Config): string {
  return isInsecureDevCookieEnabled(config) ? LEGACY_DEV_COOKIE_NAME : SESSION_COOKIE_NAME;
}

export function setSessionCookie(reply: FastifyReply, config: Config, sessionId: string): void {
  const insecureDev = isInsecureDevCookieEnabled(config);
  reply.setCookie(getSessionCookieName(config), sessionId, {
    path: '/',
    httpOnly: true,
    secure: !insecureDev,
    sameSite: 'strict'
  });
}

export function clearSessionCookie(reply: FastifyReply, config: Config): void {
  const insecureDev = isInsecureDevCookieEnabled(config);
  reply.clearCookie(getSessionCookieName(config), {
    path: '/',
    httpOnly: true,
    secure: !insecureDev,
    sameSite: 'strict'
  });
}

export function readSessionCookie(req: FastifyRequest, config: Config): string | undefined {
  const cookies = (req.cookies as Record<string, string | undefined> | undefined) || {};
  if (isInsecureDevCookieEnabled(config)) {
    return cookies[SESSION_COOKIE_NAME] || cookies[LEGACY_DEV_COOKIE_NAME];
  }
  // Fail-closed: hanya menerima cookie `__Host-session` pada mode aman/produksi/test
  return cookies[SESSION_COOKIE_NAME];
}

/**
 * Parsing `TRUST_PROXY` menjadi allowlist IP/CIDR eksplisit (SV-08 / SF-07).
 * Nilai wildcard (`true`, `*`, `0.0.0.0/0`, `::/0`, `all`) SELALU ditolak agar header
 * `X-Forwarded-For` tidak pernah dapat dipalsukan dari klien tak tepercaya.
 */
const FORBIDDEN_TRUST_PROXY_TOKENS = new Set([
  'true',
  'false',
  '*',
  'all',
  'any',
  '0.0.0.0/0',
  '::/0',
  '0'
]);

const IP_OR_CIDR_PATTERN = /^[0-9a-fA-F:.]+(?:\/\d{1,3})?$/;

export function parseTrustProxyConfig(raw?: string): false | string[] {
  if (!raw || !raw.trim()) {
    return false;
  }

  const allowed: string[] = [];
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (FORBIDDEN_TRUST_PROXY_TOKENS.has(lower)) {
      continue;
    }
    if (lower === 'loopback' || IP_OR_CIDR_PATTERN.test(token)) {
      allowed.push(token);
    }
  }

  return allowed.length > 0 ? allowed : false;
}

/**
 * Parsing allowlist CORS eksplisit (SV-07).
 * Default kosong → CORS sepenuhnya nonaktif; wildcard `*` atau `true` selalu diabaikan.
 */
export function parseCorsAllowedOrigins(raw?: string): Set<string> {
  const origins = new Set<string>();
  if (!raw || !raw.trim()) return origins;

  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token || token === '*' || token.toLowerCase() === 'true' || token.toLowerCase() === 'null') {
      continue;
    }
    try {
      const parsed = new URL(token);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Abaikan entri origin tidak valid
    }
  }

  return origins;
}

export interface CsrfCheckResult {
  ok: boolean;
  code?: string;
  error?: string;
}

/**
 * Validasi `Sec-Fetch-Site`, `Origin`, dan `Referer` terhadap `Host` / `CMS_ORIGIN` (SV-06).
 */
export function verifyOriginAndFetchSite(req: FastifyRequest, config: Config): CsrfCheckResult {
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite.trim().toLowerCase() === 'cross-site') {
    return {
      ok: false,
      code: 'csrf_cross_site',
      error: 'Permintaan lintas-situs ditolak oleh kebijakan CSRF'
    };
  }

  let configuredCmsOrigin: URL | null = null;
  if (config.CMS_ORIGIN && config.CMS_ORIGIN.trim()) {
    try {
      configuredCmsOrigin = new URL(config.CMS_ORIGIN.trim());
    } catch {
      return {
        ok: false,
        code: 'csrf_origin_mismatch',
        error: 'Konfigurasi CMS_ORIGIN tidak valid'
      };
    }
  }

  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';

  const originHeader = req.headers.origin;
  if (originHeader !== undefined) {
    const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (!rawOrigin || rawOrigin.trim().toLowerCase() === 'null') {
      return {
        ok: false,
        code: 'csrf_origin_mismatch',
        error: 'Header Origin tidak valid atau bernilai null'
      };
    }

    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(rawOrigin.trim());
    } catch {
      return {
        ok: false,
        code: 'csrf_origin_mismatch',
        error: 'Header Origin tidak valid'
      };
    }

    if (configuredCmsOrigin) {
      if (parsedOrigin.origin.toLowerCase() !== configuredCmsOrigin.origin.toLowerCase()) {
        return {
          ok: false,
          code: 'csrf_origin_mismatch',
          error: 'Origin tidak cocok dengan CMS_ORIGIN'
        };
      }
    } else if (hostHeader && parsedOrigin.host.toLowerCase() !== hostHeader) {
      return {
        ok: false,
        code: 'csrf_origin_mismatch',
        error: 'Origin tidak cocok dengan Host server'
      };
    }
  } else if (typeof req.headers.referer === 'string' && req.headers.referer.trim()) {
    let parsedReferer: URL;
    try {
      parsedReferer = new URL(req.headers.referer.trim());
    } catch {
      return {
        ok: false,
        code: 'csrf_origin_mismatch',
        error: 'Header Referer tidak valid'
      };
    }

    if (configuredCmsOrigin) {
      if (parsedReferer.origin.toLowerCase() !== configuredCmsOrigin.origin.toLowerCase()) {
        return {
          ok: false,
          code: 'csrf_origin_mismatch',
          error: 'Referer tidak cocok dengan CMS_ORIGIN'
        };
      }
    } else if (hostHeader && parsedReferer.host.toLowerCase() !== hostHeader) {
      return {
        ok: false,
        code: 'csrf_origin_mismatch',
        error: 'Referer tidak cocok dengan Host server'
      };
    }
  }

  return { ok: true };
}

/**
 * Validasi `X-CSRF-Token` menggunakan perbandingan waktu-konstan (`timingSafeEqual`) (SV-06).
 */
export function verifyCsrfToken(req: FastifyRequest, session: Session): CsrfCheckResult {
  const rawHeader = req.headers['x-csrf-token'];
  const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!headerToken || typeof headerToken !== 'string' || !session.csrf_token) {
    return {
      ok: false,
      code: 'csrf_token_invalid',
      error: 'Header X-CSRF-Token wajib disertakan untuk metode modifikasi'
    };
  }

  const providedBuf = Buffer.from(headerToken.trim(), 'utf8');
  const expectedBuf = Buffer.from(session.csrf_token, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return {
      ok: false,
      code: 'csrf_token_invalid',
      error: 'Token CSRF tidak valid'
    };
  }

  return { ok: true };
}

export function verifyCsrfAndOrigin(
  req: FastifyRequest,
  session: Session,
  config: Config
): CsrfCheckResult {
  const originCheck = verifyOriginAndFetchSite(req, config);
  if (!originCheck.ok) {
    return originCheck;
  }
  return verifyCsrfToken(req, session);
}

interface ThrottleBucket {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

/**
 * Pembatasan percobaan login brute-force per akun DAN per IP (SV-04 / SEC-T06):
 * - 5 gagal dalam jendela 15 menit → lockout eksponensial (1, 2, 4, 8, maks 15 menit).
 * - ≥ 3 gagal → captcha wajib.
 */
export class LoginThrottle {
  private readonly windowMs = 15 * 60 * 1000;
  private readonly maxFailuresBeforeLock = 5;
  private readonly captchaThreshold = 3;
  private readonly maxLockMs = 15 * 60 * 1000;
  private readonly baseLockMs = 60 * 1000;
  private readonly accountBuckets = new Map<string, ThrottleBucket>();
  private readonly ipBuckets = new Map<string, ThrottleBucket>();

  private getFreshBucket(map: Map<string, ThrottleBucket>, key: string, now: number): ThrottleBucket | undefined {
    const b = map.get(key);
    if (!b) return undefined;
    if (now - b.windowStart > this.windowMs && b.lockedUntil <= now) {
      map.delete(key);
      return undefined;
    }
    return b;
  }

  check(username: string, ip: string, now = Date.now()): {
    allowed: boolean;
    retryAfterSeconds?: number;
    requireCaptcha: boolean;
  } {
    const userKey = username.trim().toLowerCase();
    const ipKey = ip.trim() || 'unknown';

    const userBucket = this.getFreshBucket(this.accountBuckets, userKey, now);
    const ipBucket = this.getFreshBucket(this.ipBuckets, ipKey, now);

    const lockedUntil = Math.max(userBucket?.lockedUntil || 0, ipBucket?.lockedUntil || 0);
    const maxFailures = Math.max(userBucket?.failures || 0, ipBucket?.failures || 0);

    if (lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        requireCaptcha: true
      };
    }

    return {
      allowed: true,
      requireCaptcha: maxFailures >= this.captchaThreshold
    };
  }

  recordFailure(username: string, ip: string, now = Date.now()): void {
    const userKey = username.trim().toLowerCase();
    const ipKey = ip.trim() || 'unknown';

    this.incrementBucket(this.accountBuckets, userKey, now);
    this.incrementBucket(this.ipBuckets, ipKey, now);
  }

  recordSuccess(username: string): void {
    const userKey = username.trim().toLowerCase();
    this.accountBuckets.delete(userKey);
  }

  private incrementBucket(map: Map<string, ThrottleBucket>, key: string, now: number): void {
    const existing = this.getFreshBucket(map, key, now);
    if (!existing) {
      map.set(key, {
        failures: 1,
        windowStart: now,
        lockedUntil: 0
      });
      return;
    }

    existing.failures += 1;
    if (existing.failures >= this.maxFailuresBeforeLock) {
      const exponent = existing.failures - this.maxFailuresBeforeLock;
      const delay = Math.min(this.maxLockMs, this.baseLockMs * Math.pow(2, exponent));
      existing.lockedUntil = now + delay;
    }
  }
}
