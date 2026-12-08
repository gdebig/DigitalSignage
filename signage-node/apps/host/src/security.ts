import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve, sep } from 'node:path';

export const LOOPBACK_HOST = '127.0.0.1';
export const HOST_TOKEN_HEADER = 'x-signage-host';

/**
 * T-27 / DEC-005 / ND-02: Host WAJIB hanya mengikat loopback 127.0.0.1.
 */
export function assertLoopbackHost(host: string): '127.0.0.1' {
  const normalized = String(host || '').trim();
  if (normalized !== LOOPBACK_HOST) {
    throw new Error(
      `[ND-02/T-27] Host signage-node hanya boleh mengikat loopback 127.0.0.1 (diterima: "${normalized}")`
    );
  }
  return LOOPBACK_HOST;
}

export function constantTimeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface RequestGuardResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  code?: string;
}

/**
 * ND-10 / SEC-T36 / SEC-T37:
 * - Memastikan header `Host` persis `127.0.0.1:<port>` (mencegah DNS rebinding)
 * - Bila `Origin` ada, wajib persis `http://127.0.0.1:<port>`
 * - Bila `Sec-Fetch-Site` ada, wajib `same-origin` (atau `none` untuk navigasi langsung non-API)
 * - Untuk API sensitif (`/__state/*`, `/__sign`, `/__media/*`), wajib `X-Signage-Host` cocok per-boot
 */
export function verifyLoopbackRequest(
  req: IncomingMessage,
  boundPort: number,
  hostToken: string,
  options: { requireToken: boolean; allowNoneFetchSite?: boolean }
): RequestGuardResult {
  const expectedHost = `${LOOPBACK_HOST}:${boundPort}`;
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (!rawHost || rawHost !== expectedHost) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Host header tidak valid (hanya loopback 127.0.0.1 yang diizinkan)',
      code: 'invalid_host'
    };
  }

  const expectedOrigin = `http://${expectedHost}`;
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (rawOrigin && rawOrigin !== expectedOrigin) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Origin lintas-asal ditolak pada API host lokal',
      code: 'invalid_origin'
    };
  }

  const rawFetchSite =
    typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
  if (rawFetchSite) {
    const allowed = options.allowNoneFetchSite
      ? rawFetchSite === 'same-origin' || rawFetchSite === 'none'
      : rawFetchSite === 'same-origin';
    if (!allowed) {
      return {
        ok: false,
        statusCode: 403,
        error: 'Sec-Fetch-Site lintas-asal ditolak',
        code: 'invalid_fetch_site'
      };
    }
  }

  if (options.requireToken) {
    const headerVal = req.headers[HOST_TOKEN_HEADER];
    const provided = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (!provided || !constantTimeEqualString(provided.trim(), hostToken)) {
      return {
        ok: false,
        statusCode: 403,
        error: 'Token X-Signage-Host tidak valid atau tidak ada',
        code: 'invalid_host_token'
      };
    }
  }

  return { ok: true };
}

export function applyBaseSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // ND-10(d): tanpa header CORS pada host lokal
  res.removeHeader('Access-Control-Allow-Origin');
}

export function safeResolveWithin(rootDir: string, relativePath: string): string | null {
  const root = resolve(rootDir);
  const candidate = resolve(root, relativePath.replace(/^\/+/, ''));
  if (candidate === root || candidate.startsWith(root + sep)) {
    return candidate;
  }
  return null;
}
