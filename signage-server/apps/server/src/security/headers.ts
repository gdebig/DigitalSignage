import type { FastifyInstance } from 'fastify';

/**
 * Header keamanan HTTP wajib sesuai SV-09 (docs/SECURITY.md §3.3).
 */
export const SV09_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export const SV09_PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), payment=(), usb=()';

export const SV09_HSTS = 'max-age=31536000; includeSubDomains';

export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (!reply.hasHeader('Content-Security-Policy')) {
      reply.header('Content-Security-Policy', SV09_CSP);
    }
    if (!reply.hasHeader('X-Content-Type-Options')) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    if (!reply.hasHeader('X-Frame-Options')) {
      reply.header('X-Frame-Options', 'DENY');
    }
    if (!reply.hasHeader('Referrer-Policy')) {
      reply.header('Referrer-Policy', 'no-referrer');
    }
    if (!reply.hasHeader('Permissions-Policy')) {
      reply.header('Permissions-Policy', SV09_PERMISSIONS_POLICY);
    }
    if (!reply.hasHeader('Cross-Origin-Opener-Policy')) {
      reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    }
    if (!reply.hasHeader('Cross-Origin-Resource-Policy')) {
      reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    }
    if (!reply.hasHeader('Strict-Transport-Security')) {
      reply.header('Strict-Transport-Security', SV09_HSTS);
    }

    const url = req.url || '';
    const isApiOrOps =
      url.startsWith('/api/') || url === '/healthz' || url === '/metrics' || url.startsWith('/updates/');
    if (isApiOrOps && !reply.hasHeader('Cache-Control')) {
      reply.header('Cache-Control', 'no-store');
    }

    return payload;
  });
}
