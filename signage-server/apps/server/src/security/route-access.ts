import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config/index.js';
import type { Repository } from '../db/repository.js';
import type { AuthService } from '../auth/service.js';
import type { MediaItem, Screen, Session, User, UserRole } from '../db/types.js';
import {
  clearSessionCookie,
  isUnsafeHttpMethod,
  readSessionCookie,
  verifyCsrfAndOrigin,
  verifyOriginAndFetchSite
} from './csrf.js';

export type RouteAccessClass =
  | 'public'
  | 'device'
  | 'session:user'
  | 'session:contributor'
  | 'session:admin';

/**
 * Tabel otorisasi eksplisit untuk SEMUA rute pada aplikasi (SV-01 Default-Tolak & SV-02 RBAC).
 * Setiap rute yang didaftarkan di Fastify WAJIB terdaftar di tabel ini.
 * Rute yang tidak terdaftar akan ditolak dengan HTTP 403 dan menggagalkan validasi build/uji.
 */
export const ROUTE_ACCESS: Readonly<Record<string, RouteAccessClass>> = {
  // Static CMS SPA & Public Health/Bootstrap Routes (SV-01 allowlist)
  'GET /': 'public',
  'GET /assets/*': 'public',
  'GET /favicon.ico': 'public',
  'GET /healthz': 'public',
  'GET /updates/:platform/latest': 'public',
  'GET /updates/*': 'public',
  'GET /api/v1/config/fingerprint': 'public',

  // Public Auth Entrypoints (SV-03: /auth/register telah dihapus di SK0-4)
  'GET /api/v1/auth/captcha': 'public',
  'POST /api/v1/auth/login': 'public',

  // Authenticated Session Self-Service Routes
  'GET /api/v1/auth/me': 'session:user',
  'PUT /api/v1/auth/profile': 'session:user',
  'POST /api/v1/auth/logout': 'session:user',
  'POST /api/v1/auth/logout-all': 'session:user',
  'POST /api/v1/auth/mfa/setup': 'session:user',
  'POST /api/v1/auth/mfa/verify': 'session:user',

  // Ops Metrics (SV-02: Admin only)
  'GET /metrics': 'session:admin',

  // User Management (SV-02: Admin only)
  'GET /api/v1/users': 'session:admin',
  'POST /api/v1/users': 'session:admin',
  'PUT /api/v1/users/:id': 'session:admin',
  'DELETE /api/v1/users/:id': 'session:admin',
  'POST /api/v1/users/:id/reset-password': 'session:admin',

  // Player Public Onboarding / Pairing Routes (SV-01 allowlist)
  'POST /api/v1/player/register': 'public',
  'GET /api/v1/player/pairing/:device_id': 'public',

  // Player Authenticated Device Protocol Routes (deviceAuthMiddleware / WS hello)
  'GET /api/v1/player/manifest': 'device',
  'GET /api/v1/player/assets/:id': 'device',
  'POST /api/v1/player/status': 'device',
  'POST /api/v1/player/events': 'device',
  'POST /api/v1/player/uploads': 'device',
  'GET /api/v1/player/check': 'device',
  'GET /ws/player': 'device',
  'GET /events': 'device',

  // Screens Management (SV-02 + per-group enforcement in handlers)
  'GET /api/v1/screens': 'session:user',
  'POST /api/v1/screens': 'session:admin',
  'GET /api/v1/screens/:id': 'session:user',
  'GET /api/v1/screens/:id/screenshot': 'session:user',
  'PUT /api/v1/screens/:id': 'session:contributor',
  'DELETE /api/v1/screens/:id': 'session:admin',
  'POST /api/v1/screens/:id/pair': 'session:admin',
  'POST /api/v1/screens/:id/unpair': 'session:admin',
  'POST /api/v1/screens/:id/rotate-token': 'session:admin',
  'GET /api/v1/pairing/:code/fingerprint': 'session:admin',
  // Light commands allowed for contributor on allowed group; impactful commands restricted to admin in handler
  'POST /api/v1/screens/:id/commands': 'session:contributor',

  // Groups Management (SV-02 + per-group enforcement in handlers)
  'GET /api/v1/groups': 'session:user',
  'POST /api/v1/groups': 'session:admin',
  'GET /api/v1/groups/:id': 'session:user',
  'PUT /api/v1/groups/:id': 'session:contributor',
  'DELETE /api/v1/groups/:id': 'session:admin',
  'POST /api/v1/groups/:id/reload': 'session:contributor',

  // Playlists Management (SV-02: Contributor+ for CRUD, User for read)
  'GET /api/v1/playlists': 'session:user',
  'POST /api/v1/playlists': 'session:contributor',
  'GET /api/v1/playlists/:id': 'session:user',
  'PUT /api/v1/playlists/:id': 'session:contributor',
  'DELETE /api/v1/playlists/:id': 'session:contributor',

  // Media Management (SV-02: Contributor+ upload & delete own; Admin delete any)
  'GET /api/v1/media': 'session:user',
  'POST /api/v1/media/upload': 'session:contributor',
  'DELETE /api/v1/media/:id': 'session:contributor',

  // Audit & Proof-of-Play (SV-02: full audit Admin only; own audit all authenticated roles)
  'GET /api/v1/audit': 'session:admin',
  'GET /api/v1/audit/verify': 'session:admin',
  'GET /api/v1/audit/me': 'session:user',
  'GET /api/v1/proofofplay': 'session:user',
  'GET /api/v1/security/alerts': 'session:admin',

  // S2-2: Release Feed & Rollback Management (Admin only)
  'GET /api/v1/releases': 'session:admin',
  'POST /api/v1/releases': 'session:admin',
  'DELETE /api/v1/releases/:platform/:channel/:version': 'session:admin',

  // S2-4: Enrollment Token Provisioning (Admin only)
  'GET /api/v1/provisioning/tokens': 'session:admin',
  'POST /api/v1/provisioning/tokens': 'session:admin',
  'DELETE /api/v1/provisioning/tokens/:id': 'session:admin',

  // S2-5: Fleet Reporting & Alerting Rules
  'GET /api/v1/alerts': 'session:user',
  'GET /api/v1/alerts/rules': 'session:admin',
  'PUT /api/v1/alerts/rules': 'session:admin',

  // SK1-7: Signing Key Metadata & Overlap/Emergency Rotation (Admin only)
  'GET /api/v1/keys': 'session:admin',
  'POST /api/v1/keys/rotate': 'session:admin'
};

/**
 * Perintah ringan yang diizinkan untuk Kontributor pada grup layar miliknya (SV-02).
 * Seluruh perintah lain (reset, migrate, reboot, token.rotate, freeze, restart, dll.)
 * hanya boleh dijalankan oleh Admin (fail-closed).
 */
const LIGHT_COMMANDS = new Set([
  'cmd.reload',
  'cmd.screenshot',
  'cmd.check',
  'reload',
  'screenshot',
  'check'
]);

export function isLightCommand(cmd: string): boolean {
  return LIGHT_COMMANDS.has(String(cmd).trim());
}

export function canAccessGroup(user: User, groupId?: string | null): boolean {
  if (user.role === 'admin') return true;
  if (!groupId) return false;
  if (!Array.isArray(user.allowed_groups)) return false;
  return user.allowed_groups.includes(groupId);
}

export function canAccessScreen(user: User, screen: Screen): boolean {
  if (user.role === 'admin') return true;
  return canAccessGroup(user, screen.group_id);
}

export function canDeleteMedia(user: User, media: MediaItem): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'contributor') {
    return Boolean(media.uploaded_by && media.uploaded_by === user.id);
  }
  return false;
}

export function getAuthUser(req: FastifyRequest): User | null {
  return ((req as any).authUser as User | undefined) || null;
}

export function getAuthSession(req: FastifyRequest): Session | null {
  return ((req as any).authSession as Session | undefined) || null;
}

function parseSessionRole(access: RouteAccessClass): UserRole | null {
  if (access === 'session:user') return 'user';
  if (access === 'session:contributor') return 'contributor';
  if (access === 'session:admin') return 'admin';
  return null;
}

/**
 * Mendaftarkan hook global `onRoute` (pencatatan & validasi tabel routeAccess)
 * serta hook global `onRequest` (default-tolak + pemeriksaan sesi & peran RBAC).
 */
export function registerRouteAccessControl(
  app: FastifyInstance,
  db: Repository,
  authService: AuthService,
  config: Config
): void {
  const registeredRoutes = new Set<string>();

  app.addHook('onRoute', (routeOptions) => {
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    for (const m of methods) {
      const upper = String(m).toUpperCase();
      // Fastify secara otomatis membuat rute HEAD pendamping untuk GET; abaikan HEAD otomatis
      if (upper === 'HEAD') continue;
      registeredRoutes.add(`${upper} ${routeOptions.url}`);
    }
  });

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    const routeUrl = req.routeOptions?.url;
    // Biarkan notFoundHandler menangani URL yang tidak cocok dengan rute mana pun (404)
    if (!routeUrl) {
      return;
    }

    const method = req.method.toUpperCase();
    const lookupKey = method === 'HEAD' ? `GET ${routeUrl}` : `${method} ${routeUrl}`;
    const access = ROUTE_ACCESS[lookupKey];

    // SV-01 Default-tolak: rute yang tidak terdaftar pada tabel routeAccess wajib ditolak (403)
    if (!access) {
      reply.status(403).send({
        error: 'Rute tidak terdaftar pada kebijakan akses (default-deny)',
        code: 'route_unregistered'
      });
      return reply;
    }

    if (access === 'public') {
      // SV-06: cegah login CSRF lintas-origin pada POST /api/v1/auth/login
      if (lookupKey === 'POST /api/v1/auth/login') {
        const originCheck = verifyOriginAndFetchSite(req, config);
        if (!originCheck.ok) {
          reply.status(403).send({
            error: originCheck.error || 'Permintaan lintas-origin ditolak',
            code: originCheck.code || 'csrf_origin_mismatch'
          });
          return reply;
        }
      }
      return;
    }

    if (access === 'device') {
      return;
    }

    const requiredRole = parseSessionRole(access);
    if (!requiredRole) {
      reply.status(403).send({
        error: 'Konfigurasi akses rute tidak valid',
        code: 'forbidden'
      });
      return reply;
    }

    const sessionId = readSessionCookie(req, config);
    if (!sessionId) {
      reply.status(401).send({
        error: 'Autentikasi diperlukan',
        code: 'unauthenticated'
      });
      return reply;
    }

    let session: Session | undefined;
    try {
      session = await db.getSession(sessionId);
    } catch {
      reply.header('Retry-After', '5').status(503).send({
        error: 'Database temporarily unavailable',
        code: 'service_unavailable'
      });
      return reply;
    }
    if (!session) {
      clearSessionCookie(reply, config);
      reply.status(401).send({
        error: 'Sesi tidak valid atau telah kedaluwarsa',
        code: 'unauthenticated'
      });
      return reply;
    }

    let user: User | undefined;
    try {
      user = await db.getUserById(session.user_id);
    } catch {
      reply.header('Retry-After', '5').status(503).send({
        error: 'Database temporarily unavailable',
        code: 'service_unavailable'
      });
      return reply;
    }
    if (!user) {
      clearSessionCookie(reply, config);
      reply.status(401).send({
        error: 'Pengguna sesi tidak ditemukan',
        code: 'unauthenticated'
      });
      return reply;
    }

    // SK1-1 / SV-05: Periksa batas kedaluwarsa mutlak & batas diam (idle timeout 15m Admin / 30m non-Admin)
    const now = Date.now();
    const idleTimeoutMs =
      typeof session.idle_timeout_ms === 'number'
        ? session.idle_timeout_ms
        : user.role === 'admin'
          ? 15 * 60 * 1000
          : 30 * 60 * 1000;
    if (
      session.expires_at < now ||
      (typeof session.last_activity_at === 'number' && now - session.last_activity_at > idleTimeoutMs)
    ) {
      await db.deleteSession(session.id);
      clearSessionCookie(reply, config);
      reply.status(401).send({
        error: 'Sesi telah kedaluwarsa atau melewati batas diam',
        code: 'session_expired'
      });
      return reply;
    }
    const prevActivity = session.last_activity_at ?? 0;
    session.last_activity_at = now;
    if (now - prevActivity > 10_000) {
      await db.createSession(session);
    }

    (req as any).authUser = user;
    (req as any).authSession = session;

    if (!authService.hasRole(user.role, requiredRole)) {
      reply.status(403).send({
        error: 'Akses ditolak: peran tidak memiliki izin untuk operasi ini',
        code: 'forbidden'
      });
      return reply;
    }

    // SV-06: Semua metode tak aman (POST/PUT/PATCH/DELETE) pada sesi CMS wajib validasi CSRF + Origin + Sec-Fetch-Site
    if (isUnsafeHttpMethod(method)) {
      const csrfCheck = verifyCsrfAndOrigin(req, session, config);
      if (!csrfCheck.ok) {
        reply.status(403).send({
          error: csrfCheck.error || 'Validasi CSRF gagal',
          code: csrfCheck.code || 'csrf_token_invalid'
        });
        return reply;
      }
    }
  });

  const assertAllRoutesRegistered = () => {
    const unregistered: string[] = [];
    for (const key of registeredRoutes) {
      if (!(key in ROUTE_ACCESS)) {
        unregistered.push(key);
      }
    }

    const stale: string[] = [];
    for (const key of Object.keys(ROUTE_ACCESS)) {
      if (!registeredRoutes.has(key)) {
        stale.push(key);
      }
    }

    if (unregistered.length > 0 || stale.length > 0) {
      const parts: string[] = [];
      if (unregistered.length > 0) {
        parts.push(`Unregistered routes missing from ROUTE_ACCESS: ${unregistered.join(', ')}`);
      }
      if (stale.length > 0) {
        parts.push(`Stale entries in ROUTE_ACCESS not registered in app: ${stale.join(', ')}`);
      }
      throw new Error(parts.join(' | '));
    }
  };

  (app as any).registeredRoutes = registeredRoutes;
  (app as any).routeAccess = ROUTE_ACCESS;
  (app as any).assertAllRoutesRegistered = assertAllRoutesRegistered;
}
