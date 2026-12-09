import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyWebsocket from '@fastify/websocket';
import { randomUUID } from 'node:crypto';
import { existsSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { powerPolicySchema } from '@signage/protocol';

import type { Config } from './config/index.js';
import type { Repository } from './db/repository.js';
import { JsonRepository } from './db/json-repository.js';
import { PgRepository } from './db/pg-repository.js';
import { PgReadinessManager, type PgReadinessOptions } from './db/readiness.js';
import type { User } from './db/types.js';
import { AuthService, validatePasswordPolicy } from './auth/service.js';
import { CaptchaService } from './auth/captcha.js';
import { KeyService } from './keys/service.js';
import { PairingService } from './pairing/service.js';
import { ManifestService } from './manifest/service.js';
import { RealtimeService } from './realtime/service.js';
import { MediaService } from './media/service.js';
import { UpdatesService, ReleaseServiceError } from './updates/service.js';
import { EnrollmentService } from './provisioning/enrollment.js';
import { OpsService } from './ops/service.js';
import { AlertingService, AlertRulesValidationError } from './ops/alerts.js';
import { createDeviceAuthMiddleware } from './device-auth/middleware.js';
import {
  registerRouteAccessControl,
  canAccessGroup,
  canAccessScreen,
  canDeleteMedia,
  isLightCommand,
  getAuthUser
} from './security/route-access.js';
import {
  safeJoin,
  safeJoinExistingFile,
  PathTraversalError
} from './security/safe-join.js';
import { UploadValidationError, DEFAULT_MAX_VIDEO_BYTES } from './security/upload.js';
import {
  clearSessionCookie,
  LoginThrottle,
  parseCorsAllowedOrigins,
  parseTrustProxyConfig,
  readSessionCookie,
  setSessionCookie
} from './security/csrf.js';
import { validateProductionSecrets } from './security/secrets.js';
import { PairingRateLimiter, registerGlobalRateLimit } from './security/rate-limit.js';
import {
  enrichScreensWithDiagnostics,
  enrichScreenWithDiagnostics,
  mergeScreenTelemetry
} from './screens/diagnostics.js';
import { registerSecurityHeaders } from './security/headers.js';
import { verifyAuditChain } from './security/audit-chain.js';
import { SecurityMonitor } from './security/monitor.js';
import {
  isJsonDepthAllowed,
  playerEventBodySchema,
  playerStatusBodySchema,
  playerUploadBodySchema
} from './security/validation.js';
import { pairingRegisterRequestSchema } from '@signage/protocol';

export interface BuildAppOptions {
  repository?: Repository;
  pgReadiness?: PgReadinessOptions;
}

export function buildApp(config: Config, options?: BuildAppOptions): FastifyInstance {
  // SV-14: Pastikan produksi tidak pernah start dengan rahasia bawaan/lemah
  validateProductionSecrets(config);

  const trustProxy = parseTrustProxyConfig(config.TRUST_PROXY);
  const app = Fastify({
    logger: false,
    trustProxy,
    bodyLimit: 50 * 1024 * 1024
  });

  // Services
  const isTestEnv = config.NODE_ENV === 'test' || process.env.VITEST === 'true';
  const db: Repository =
    options?.repository ??
    (config.DATABASE_URL
      ? new PgRepository({ connectionString: config.DATABASE_URL, storageDir: config.STORAGE_DIR })
      : new JsonRepository(config.STORAGE_DIR));
  const authService = new AuthService(db, config.SECRETS_KEY || config.COOKIE_SECRET);
  const captchaService = new CaptchaService();
  const loginThrottle = new LoginThrottle();
  const registerRateLimiter = new PairingRateLimiter();
  const pairRateLimiter = new PairingRateLimiter();
  const keyService = new KeyService(
    isTestEnv ? undefined : config.STORAGE_DIR,
    config.SECRETS_KEY || config.COOKIE_SECRET
  );
  const pairingService = new PairingService(db, keyService);
  const manifestService = new ManifestService(db, keyService, {
    fallbackAllMedia: config.MANIFEST_FALLBACK_ALL_MEDIA
  });
  const wsMaxPerIp = config.WS_MAX_CONNECTIONS_PER_IP ?? (isTestEnv ? 100 : 20);
  const realtimeService = new RealtimeService(db, keyService, manifestService, {
    maxConnectionsPerIp: wsMaxPerIp,
    maxConnectionsTotal: config.WS_MAX_CONNECTIONS_TOTAL ?? 500
  });
  const mediaService = new MediaService(db, config.STORAGE_DIR);
  const updatesService = new UpdatesService(
    config.RELEASE_SIGNING_KEY,
    config.STORAGE_DIR,
    config.RELEASE_SIGNING_PUBLIC_KEY
  );
  const enrollmentService = new EnrollmentService(config.STORAGE_DIR);
  const opsService = new OpsService(db);
  const alertingService = new AlertingService(config.STORAGE_DIR);
  const securityMonitor = new SecurityMonitor();

  const ensureInitialAdmin = async () => {
    const initialAdmin = await db.getUserByUsername(config.ADMIN_INITIAL_USERNAME);
    if (!initialAdmin) {
      await db.saveUser({
        id: 'usr-admin-01',
        username: config.ADMIN_INITIAL_USERNAME,
        password_hash: authService.hashPassword(config.ADMIN_INITIAL_PASSWORD),
        role: 'admin',
        totp_enabled: false,
        created_at: Date.now()
      });
    }
  };

  let pgReadinessManager: PgReadinessManager | null = null;

  if (db.init) {
    pgReadinessManager = new PgReadinessManager(async () => {
      await db.init!();
      await ensureInitialAdmin();
      await mediaService.syncExistingFiles();
    }, options?.pgReadiness);

    // S1-4: Server tidak keluar bila PG belum siap; coba ulang dengan backoff eksponensial
    app.addHook('onReady', async () => {
      await pgReadinessManager!.start();
    });
  } else {
    // Mode JsonRepository sinkron: pastikan admin awal tersedia segera setelah buildApp()
    const initialAdmin = db.getUserByUsername(config.ADMIN_INITIAL_USERNAME);
    if (!initialAdmin) {
      db.saveUser({
        id: 'usr-admin-01',
        username: config.ADMIN_INITIAL_USERNAME,
        password_hash: authService.hashPassword(config.ADMIN_INITIAL_PASSWORD),
        role: 'admin',
        totp_enabled: false,
        created_at: Date.now()
      });
    }
  }

  // SV-07: CORS dinonaktifkan secara default (CMS same-origin).
  // Hanya jika CORS_ALLOWED_ORIGINS diatur eksplisit, izinkan origin tepat pada allowlist (tidak pernah origin:true/*).
  const allowedCorsOrigins = parseCorsAllowedOrigins(config.CORS_ALLOWED_ORIGINS);
  if (allowedCorsOrigins.size > 0) {
    app.addHook('onSend', async (req, reply, payload) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (origin && allowedCorsOrigins.has(origin.toLowerCase())) {
        reply.header('Access-Control-Allow-Origin', origin);
        reply.header('Access-Control-Allow-Credentials', 'true');
        reply.header('Vary', 'Origin');
      }
      return payload;
    });
  }

  app.register(fastifyCookie, {
    secret: config.COOKIE_SECRET
  });

  app.register(fastifyMultipart, {
    limits: {
      fileSize: DEFAULT_MAX_VIDEO_BYTES // 2 GiB max untuk video; gambar dibatasi 50 MiB saat streaming (SV-10)
    }
  });

  app.register(fastifyWebsocket, {
    options: {
      maxPayload: config.WS_MAX_PAYLOAD_BYTES ?? 1024 * 1024
    }
  });

  // SK1-2 / SV-28: Global HTTP API rate limit per IP (menghormati TRUST_PROXY)
  registerGlobalRateLimit(app, config);

  // Register global default-deny, RBAC & CSRF route access control (SK0-1 / SK0-4 / SV-01 / SV-02 / SV-06)
  registerRouteAccessControl(app, db, authService, config);

  // Register global SV-09 security headers & API Cache-Control: no-store (SK0-6 / SEC-T09)
  registerSecurityHeaders(app);

  // SK1-3 / SC-04: Simpan byte mentah badan (`rawBody`) sebelum parsing JSON agar verifikasi X-Sig-Ver: 2 presisi per byte
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf-8');
    (req as any).rawBody = buf;
    const str = buf.toString('utf-8');
    if (!str || str.trim() === '') {
      done(null, {});
      return;
    }
    try {
      const json = JSON.parse(str);
      done(null, json);
    } catch (err: any) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Expose services on app for tests
  (app as any).db = db;
  (app as any).authService = authService;
  (app as any).keyService = keyService;
  (app as any).manifestService = manifestService;
  (app as any).realtimeService = realtimeService;
  (app as any).mediaService = mediaService;
  (app as any).captchaService = captchaService;

  // S0-3 / S1-3: pembersihan nonce & sesi kadaluarsa dijalankan oleh app (satu-satunya pemilik state)
  const nonceCleanupTimer = setInterval(() => {
    void Promise.resolve(db.cleanExpiredNonces()).catch(() => {});
    void Promise.resolve(db.cleanExpiredSessions()).catch(() => {});
  }, 60_000);
  if (typeof nonceCleanupTimer.unref === 'function') {
    nonceCleanupTimer.unref();
  }

  // S0-2 / S0-3 / S0-4 / S1-4: hentikan timer realtime, kesiapan PG & nonce, lalu tutup repository saat Fastify ditutup
  app.addHook('onClose', async () => {
    pgReadinessManager?.stop();
    realtimeService.close();
    clearInterval(nonceCleanupTimer);
    await db.close();
  });

  const deviceAuthMiddleware = createDeviceAuthMiddleware(db, {
    sigV1DeprecationDate: config.SIG_V1_DEPRECATION_DATE,
    serverStartedAtSec: Math.floor(Date.now() / 1000),
    onSecurityEvent: (kind, meta) => securityMonitor.recordEvent(kind, meta)
  });

  // Helper to locate compiled CMS SPA dist directory
  const candidateCmsPaths = [
    fileURLToPath(new URL('../../cms/dist', import.meta.url)),
    join(process.cwd(), 'signage-server/apps/cms/dist'),
    join(process.cwd(), 'apps/cms/dist'),
    join(process.cwd(), '../cms/dist'),
    join(process.cwd(), 'cms/dist')
  ];
  let cmsDistPath: string | null = null;
  let cmsAssetsPath: string | null = null;
  for (const p of candidateCmsPaths) {
    if (existsSync(p) && safeJoinExistingFile(p, 'index.html')) {
      cmsDistPath = p;
      cmsAssetsPath = safeJoin(p, 'assets');
      break;
    }
  }

  // 1. Root & CMS SPA Static Routes (SV-12: safeJoin + streaming, no readFileSync)
  app.get('/', async (req, reply) => {
    if (cmsDistPath) {
      const indexFile = safeJoinExistingFile(cmsDistPath, 'index.html');
      if (indexFile) {
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .type('text/html; charset=utf-8')
          .send(createReadStream(indexFile));
      }
    }

    return reply.type('text/html; charset=utf-8').send(`
      <!DOCTYPE html>
      <html lang="id">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Digital Signage Server</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
            .card { background: #1e293b; padding: 2.5rem; border-radius: 8px; border: 1px solid #334155; text-align: center; max-width: 480px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.5); }
            h1 { color: #38bdf8; margin-bottom: 1rem; font-size: 1.6rem; }
            p { color: #94a3b8; line-height: 1.6; margin-bottom: 1.5rem; }
            .btn { display: inline-block; padding: 0.6rem 1.2rem; background: #38bdf8; color: #0f172a; border-radius: 4px; text-decoration: none; font-weight: bold; margin: 0.25rem; }
            .btn-secondary { background: #334155; color: #fff; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>Digital Signage Server Aktif</h1>
            <p>Layanan API dan WebSocket berjalan normal pada port 3000.</p>
            <div>
              <a href="/healthz" class="btn btn-secondary">Status Sistem</a>
            </div>
          </div>
        </body>
      </html>
    `);
  });

  // Serve compiled CMS static assets (/assets/*) strictly guarded by safeJoin (SV-12 / SF-02)
  app.get('/assets/*', async (req, reply) => {
    const rawUrl = req.raw.url || '';
    const rawPathOnly = rawUrl.split('?')[0];
    // Tolak secara eksplisit percobaan traversal mentah maupun URL-encoded pada raw URL
    if (
      rawPathOnly.includes('..') ||
      /%2e/i.test(rawPathOnly) ||
      /%00/i.test(rawPathOnly) ||
      /%5c/i.test(rawPathOnly) ||
      rawPathOnly.includes('\\')
    ) {
      return reply.status(403).send({ error: 'Invalid asset path', code: 'path_traversal' });
    }

    if (cmsAssetsPath) {
      const assetFile = (req.params as any)['*'];
      let filePath: string | null;
      try {
        filePath = safeJoinExistingFile(cmsAssetsPath, assetFile);
      } catch (err) {
        if (err instanceof PathTraversalError) {
          return reply.status(403).send({ error: 'Invalid asset path', code: 'path_traversal' });
        }
        throw err;
      }

      if (filePath) {
        const ext = filePath.split('.').pop()?.toLowerCase() || '';
        const mimeTypes: Record<string, string> = {
          js: 'application/javascript; charset=utf-8',
          css: 'text/css; charset=utf-8',
          svg: 'image/svg+xml',
          png: 'image/png',
          jpg: 'image/jpeg',
          woff2: 'font/woff2'
        };
        const mime = mimeTypes[ext] || 'application/octet-stream';
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .type(mime)
          .send(createReadStream(filePath));
      }
    }
    return reply.status(404).send({ error: 'Asset not found' });
  });

  // Favicon
  app.get('/favicon.ico', async (req, reply) => {
    if (cmsDistPath) {
      const icoFile = safeJoinExistingFile(cmsDistPath, 'favicon.ico');
      if (icoFile) {
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .type('image/x-icon')
          .send(createReadStream(icoFile));
      }
    }
    return reply.status(204).send();
  });

  // 2. Ops & Monitoring (S0-7: /healthz 503 saat repository tidak sehat + X-Server-Time + SK1-3 X-Sig-Ver: 2)
  app.get('/healthz', async (_req, reply) => {
    const { statusCode, body } = await opsService.getHealth();
    reply.header('X-Server-Time', body.timestamp);
    reply.header('X-Sig-Ver', '2');
    return reply.status(statusCode).send(body);
  });
  app.get('/metrics', async () => await opsService.getMetrics());

  // 2. Updates Feed (SV-18 / SK0-6 / S2-2: 204 No Content bila belum ada rilis terverifikasi;
  //    melayani metadata bertanda tangan Ed25519 per kanal stable/canary & artefak terverifikasi SHA-256)
  app.get('/updates/:platform/latest', async (req, reply) => {
    const { platform } = req.params as { platform: string };
    const { channel } = req.query as { channel?: string };
    const update = updatesService.getLatestUpdate(platform, channel || 'stable');
    if (!update) {
      return reply.status(204).send();
    }
    return update;
  });

  app.get('/updates/*', async (req, reply) => {
    const wildcard = String((req.params as any)['*'] || '');
    if (wildcard.startsWith('binaries/')) {
      const filename = wildcard.slice('binaries/'.length);
      const artifact = updatesService.getVerifiedArtifact(filename);
      if (artifact) {
        reply
          .header('Content-Type', 'application/octet-stream')
          .header('X-Release-Sha256', artifact.sha256)
          .header('Content-Length', artifact.size);
        return reply.send(createReadStream(artifact.filePath));
      }
    }
    return reply.status(204).send();
  });

  // S2-2: Admin Release Feed & Rollback Management
  app.get('/api/v1/releases', async () => {
    return {
      release_public_key_pem: updatesService.getReleasePublicKeyPem(),
      releases: updatesService.listReleases()
    };
  });

  app.post('/api/v1/releases', async (req, reply) => {
    const user = await getSessionUser(req);
    const body = (req.body || {}) as any;
    try {
      const created = updatesService.publishRelease(body);
      if (user) {
        await db.saveAudit({
          id: randomUUID(),
          user_id: user.id,
          action: 'release.publish',
          target_type: 'release',
          target_id: `${created.platform}:${created.channel}:${created.version}`,
          details: { sha256: created.sha256, size: created.size },
          ts: Date.now()
        });
      }
      return reply.status(201).send(created);
    } catch (err: any) {
      if (err instanceof ReleaseServiceError) {
        return reply.status(err.statusCode).send({ error: err.message, code: err.code });
      }
      return reply.status(400).send({ error: err?.message || 'Gagal menerbitkan rilis' });
    }
  });

  app.delete('/api/v1/releases/:platform/:channel/:version', async (req, reply) => {
    const user = await getSessionUser(req);
    const { platform, channel, version } = req.params as {
      platform: string;
      channel: string;
      version: string;
    };
    const deleted = updatesService.deleteRelease(platform, channel, version);
    if (!deleted) {
      return reply.status(404).send({ error: 'Rilis tidak ditemukan' });
    }
    if (user) {
      await db.saveAudit({
        id: randomUUID(),
        user_id: user.id,
        action: 'release.rollback_delete',
        target_type: 'release',
        target_id: `${platform}:${channel}:${version}`,
        details: {},
        ts: Date.now()
      });
    }
    return { ok: true, latest: updatesService.getLatestUpdate(platform, channel) };
  });

  // S2-4: Admin Provisioning Enrollment Token CRUD
  app.get('/api/v1/provisioning/tokens', async () => {
    return { tokens: enrollmentService.listTokens() };
  });

  app.post('/api/v1/provisioning/tokens', async (req, reply) => {
    const user = await getSessionUser(req);
    const body = (req.body || {}) as any;
    const groupId = body.group_id ? String(body.group_id).trim() : null;
    if (groupId) {
      const grp = await db.getGroupById(groupId);
      if (!grp) {
        return reply.status(404).send({ error: `Group ${groupId} tidak ditemukan` });
      }
    }
    const created = enrollmentService.createToken({
      group_id: groupId,
      name_prefix: body.name_prefix ? String(body.name_prefix) : null,
      max_uses: body.max_uses !== undefined ? Number(body.max_uses) : 1,
      ttl_minutes: body.ttl_minutes !== undefined ? Number(body.ttl_minutes) : 60,
      created_by: user?.id || 'admin'
    });
    if (user) {
      await db.saveAudit({
        id: randomUUID(),
        user_id: user.id,
        action: 'provisioning.token.create',
        target_type: 'enrollment_token',
        target_id: created.id,
        details: { group_id: created.group_id, max_uses: created.max_uses, expires_at: created.expires_at },
        ts: Date.now()
      });
    }
    return reply.status(201).send(created);
  });

  app.delete('/api/v1/provisioning/tokens/:id', async (req, reply) => {
    const user = await getSessionUser(req);
    const { id } = req.params as { id: string };
    const revoked = enrollmentService.revokeToken(id);
    if (!revoked) {
      return reply.status(404).send({ error: 'Enrollment token tidak ditemukan' });
    }
    if (user) {
      await db.saveAudit({
        id: randomUUID(),
        user_id: user.id,
        action: 'provisioning.token.revoke',
        target_type: 'enrollment_token',
        target_id: id,
        details: {},
        ts: Date.now()
      });
    }
    return { ok: true };
  });

  // Helper to get authenticated session user
  async function getSessionUser(req: any): Promise<User | null> {
    const authUser = getAuthUser(req);
    if (authUser) return authUser;
    const sessionId = readSessionCookie(req, config);
    if (!sessionId) return null;
    const session = await db.getSession(sessionId);
    if (!session) return null;
    return (await db.getUserById(session.user_id)) || null;
  }

  // Helper to ensure request is from an admin
  async function requireAdmin(req: any, reply: any): Promise<User | null> {
    const user = await getSessionUser(req);
    if (!user) {
      reply.status(401).send({ error: 'Sesi login tidak valid atau telah berakhir' });
      return null;
    }
    if (user.role !== 'admin') {
      reply.status(403).send({ error: 'Akses ditolak. Fitur ini hanya untuk role Admin.' });
      return null;
    }
    return user;
  }

  // 3. Auth & Captcha Endpoints
  app.get('/api/v1/auth/captcha', async (req, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    reply.header('Pragma', 'no-cache');
    reply.header('Expires', '0');
    const res = captchaService.generate();
    return {
      captcha_id: res.id,
      captcha_svg: res.svg,
      id: res.id,
      svg: res.svg
    };
  });

  app.post('/api/v1/auth/login', async (req, reply) => {
    if (!(await db.isHealthy())) {
      reply.header('Retry-After', '5').status(503).send({
        error: 'Database temporarily unavailable',
        code: 'service_unavailable',
        server_time: Date.now()
      });
      return;
    }
    const { username, password, totp_code, captcha_id, captcha_answer } = req.body as any;
    if (!username || !password) {
      reply.status(400).send({ error: 'Username dan kata sandi wajib diisi' });
      return;
    }

    const normalizedUsername = String(username).trim();
    const clientIp = req.ip || 'unknown';
    const throttleStatus = loginThrottle.check(normalizedUsername, clientIp);
    if (!throttleStatus.allowed) {
      reply
        .header('Retry-After', String(throttleStatus.retryAfterSeconds ?? 60))
        .status(429)
        .send({ error: 'Terlalu banyak percobaan login gagal. Silakan coba lagi nanti.' });
      return;
    }

    const isTest = config.NODE_ENV === 'test' || process.env.VITEST === 'true';
    // Verify Captcha: required if captcha_id is passed, or outside test environment
    if (captcha_id || !isTest) {
      if (!captchaService.verify(captcha_id, captcha_answer)) {
        reply.status(400).send({ error: 'Jawaban Captcha tidak tepat atau telah kedaluwarsa. Silakan muat ulang captcha dan coba lagi.' });
        return;
      }
    }

    const user = await db.getUserByUsername(normalizedUsername);
    if (!user || !authService.verifyPassword(String(password), user.password_hash)) {
      loginThrottle.recordFailure(normalizedUsername, clientIp);
      securityMonitor.recordEvent('login_failed', {
        actor: normalizedUsername,
        ip: clientIp,
        detail: { reason: 'invalid_credentials' }
      });
      // Respons seragam (tanpa enumerasi keberadaan akun — SV-04 / SEC-T06)
      reply.status(401).send({ error: 'Username atau kata sandi tidak valid' });
      return;
    }

    if (user.totp_enabled && user.totp_secret) {
      const mfaCheck = authService.verifyTotpWithReplayGuard(user, String(totp_code || ''));
      if (!mfaCheck.ok) {
        loginThrottle.recordFailure(normalizedUsername, clientIp);
        securityMonitor.recordEvent('login_failed', {
          actor: normalizedUsername,
          ip: clientIp,
          detail: { reason: 'invalid_totp' }
        });
        reply.status(401).send({ error: 'Kode TOTP tidak valid atau belum diisi', mfa_required: true });
        return;
      }
      await db.saveUser(user);
    }

    if (user.role === 'admin') {
      securityMonitor.recordAdminLoginIp(user.id, clientIp);
    }

    // SK1-1 / SV-04: Migrasi transparan hash sandi lawas (mis. scrypt) ke Argon2id saat login sukses
    if (authService.needsRehash(user.password_hash)) {
      user.password_hash = authService.hashPassword(String(password));
      await db.saveUser(user);
    }

    // SK1-1 / SV-05: Rotasi sesi pada setiap login (hapus sesi lama dari cookie bila ada)
    const previousSessionId = readSessionCookie(req, config);
    if (previousSessionId) {
      await db.deleteSession(previousSessionId);
    }

    loginThrottle.recordSuccess(normalizedUsername);

    const { session, csrfToken } = await authService.createSession(user);
    setSessionCookie(reply, config, session.id);

    await db.saveAudit({
      id: randomUUID(),
      user_id: user.id,
      action: 'login',
      target_type: 'user',
      target_id: user.id,
      details: { username: user.username, role: user.role, ip: clientIp },
      ts: Date.now()
    });

    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        name: user.name || user.username,
        email: user.email || '',
        totp_enabled: user.totp_enabled
      },
      csrf_token: csrfToken
    };
  });

  // SV-03 / SF-04: Pendaftaran mandiri (POST /api/v1/auth/register) dihapus; akun hanya dibuat oleh Admin.

  app.put('/api/v1/auth/profile', async (req, reply) => {
    const user = await getSessionUser(req);
    if (!user) {
      reply.status(401).send({ error: 'Sesi login tidak ditemukan. Silakan login kembali.' });
      return;
    }

    const { name, email, username, current_password, new_password } = req.body as any;

    // Ubah password jika new_password diisi
    if (new_password) {
      if (!current_password) {
        reply.status(400).send({ error: 'Kata sandi saat ini wajib diisi untuk mengubah kata sandi' });
        return;
      }
      if (!authService.verifyPassword(current_password, user.password_hash)) {
        reply.status(400).send({ error: 'Kata sandi saat ini tidak cocok' });
        return;
      }
      const pwCheck = validatePasswordPolicy(String(new_password), user.username);
      if (!pwCheck.ok) {
        reply.status(400).send({ error: pwCheck.error || 'Kata sandi baru tidak memenuhi kebijakan keamanan' });
        return;
      }
      user.password_hash = authService.hashPassword(String(new_password));
      user.must_change_password = false;
      const currentSessionId = readSessionCookie(req, config) || undefined;
      await authService.revokeAllUserSessions(user.id, currentSessionId);
    }

    // Ubah username jika diisi dan berbeda
    if (username && username.trim() !== user.username) {
      const trimmed = username.trim();
      if (trimmed.length < 3) {
        reply.status(400).send({ error: 'Username minimal 3 karakter' });
        return;
      }
      const existing = await db.getUserByUsername(trimmed);
      if (existing && existing.id !== user.id) {
        reply.status(400).send({ error: `Username "${trimmed}" sudah digunakan oleh akun lain.` });
        return;
      }
      user.username = trimmed;
    }

    if (name !== undefined) user.name = String(name).trim();
    if (email !== undefined) user.email = String(email).trim();

    await db.saveUser(user);

    await db.saveAudit({
      id: randomUUID(),
      user_id: user.id,
      action: 'update_profile',
      target_type: 'user',
      target_id: user.id,
      details: { username: user.username, password_changed: !!new_password },
      ts: Date.now()
    });

    return {
      ok: true,
      message: 'Profil berhasil diperbarui',
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        name: user.name || user.username,
        email: user.email || '',
        totp_enabled: user.totp_enabled
      }
    };
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    const sessionId = readSessionCookie(req, config);
    if (sessionId) {
      await db.deleteSession(sessionId);
    }
    clearSessionCookie(reply, config);
    return { ok: true };
  });

  // SK1-1 / SV-05: Cabut seluruh sesi aktif pengguna di semua perangkat
  app.post('/api/v1/auth/logout-all', async (req, reply) => {
    const user = await getSessionUser(req);
    if (!user) {
      reply.status(401).send({ error: 'Autentikasi diperlukan' });
      return;
    }
    const revoked = await authService.revokeAllUserSessions(user.id);
    clearSessionCookie(reply, config);
    await db.saveAudit({
      id: randomUUID(),
      user_id: user.id,
      action: 'logout_all',
      target_type: 'user',
      target_id: user.id,
      details: { revoked_sessions: revoked },
      ts: Date.now()
    });
    return { ok: true, revoked };
  });

  // SK1-1 / SV-04: Setup TOTP MFA (rahasia terenkripsi AES-256-GCM saat diam + 10 kode pemulihan sekali pakai)
  app.post('/api/v1/auth/mfa/setup', async (req, reply) => {
    const user = await getSessionUser(req);
    if (!user) {
      reply.status(401).send({ error: 'Autentikasi diperlukan' });
      return;
    }
    const secret = authService.generateTotpSecret();
    const encryptedSecret = authService.encryptTotpSecret(secret);
    const { codes, hashes } = authService.generateRecoveryCodes(10);

    user.totp_secret = encryptedSecret;
    user.totp_enabled = false;
    user.totp_last_used_step = null;
    user.totp_recovery_hashes = hashes;
    await db.saveUser(user);

    await db.saveAudit({
      id: randomUUID(),
      user_id: user.id,
      action: 'mfa_setup',
      target_type: 'user',
      target_id: user.id,
      details: { username: user.username },
      ts: Date.now()
    });

    return {
      secret,
      otpauth_uri: authService.buildOtpAuthUri(user.username, secret),
      recovery_codes: codes
    };
  });

  // SK1-1 / SV-04: Verifikasi & aktifkan TOTP MFA (catat step terakhir untuk anti-replay)
  app.post('/api/v1/auth/mfa/verify', async (req, reply) => {
    const user = await getSessionUser(req);
    if (!user) {
      reply.status(401).send({ error: 'Autentikasi diperlukan' });
      return;
    }
    if (!user.totp_secret) {
      reply.status(400).send({ error: 'Setup MFA belum dijalankan untuk akun ini' });
      return;
    }
    const { totp_code } = (req.body || {}) as { totp_code?: string };
    const matchedStep = authService.verifyTotpStep(user.totp_secret, String(totp_code || ''));
    if (matchedStep === null) {
      reply.status(400).send({ error: 'Kode TOTP tidak valid' });
      return;
    }
    user.totp_enabled = true;
    user.totp_last_used_step = matchedStep;
    await db.saveUser(user);

    await db.saveAudit({
      id: randomUUID(),
      user_id: user.id,
      action: 'mfa_enable',
      target_type: 'user',
      target_id: user.id,
      details: { username: user.username },
      ts: Date.now()
    });

    return { ok: true, totp_enabled: true };
  });

  app.get('/api/v1/auth/me', async (req, reply) => {
    const sessionId = readSessionCookie(req, config);
    if (!sessionId) {
      return { user: null };
    }
    const session = await db.getSession(sessionId);
    if (!session) {
      clearSessionCookie(reply, config);
      return { user: null };
    }
    const user = await db.getUserById(session.user_id);
    if (!user) {
      clearSessionCookie(reply, config);
      return { user: null };
    }
    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        name: user.name || user.username,
        email: user.email || '',
        totp_enabled: user.totp_enabled
      },
      csrf_token: session.csrf_token
    };
  });

  // User Management Endpoints (Admin Role Only)
  app.get('/api/v1/users', async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;

    return (await db.listUsers()).map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role,
      name: u.name || u.username,
      email: u.email || '',
      totp_enabled: u.totp_enabled,
      created_at: u.created_at
    }));
  });

  app.post('/api/v1/users', async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;

    const { username, password, role, name, email, allowed_groups } = req.body as any;
    if (!username || !password) {
      reply.status(400).send({ error: 'Username dan kata sandi wajib diisi' });
      return;
    }

    const trimmed = String(username).trim();
    if (trimmed.length < 3) {
      reply.status(400).send({ error: 'Username minimal 3 karakter' });
      return;
    }

    const pwCheck = validatePasswordPolicy(String(password), trimmed);
    if (!pwCheck.ok) {
      reply.status(400).send({ error: pwCheck.error || 'Kata sandi tidak memenuhi kebijakan keamanan' });
      return;
    }

    const existing = await db.getUserByUsername(trimmed);
    if (existing) {
      reply.status(400).send({ error: `Username "${trimmed}" sudah digunakan.` });
      return;
    }

    const validRoles = ['admin', 'contributor', 'user'];
    const assignedRole = validRoles.includes(role) ? role : 'contributor';

    const newUser: User = {
      id: `usr-${randomUUID().slice(0, 8)}`,
      username: trimmed,
      password_hash: authService.hashPassword(String(password)),
      role: assignedRole as any,
      name: name ? String(name).trim() : trimmed,
      email: email ? String(email).trim() : '',
      allowed_groups: Array.isArray(allowed_groups) ? allowed_groups.map(String) : [],
      totp_enabled: false,
      created_at: Date.now()
    };

    await db.saveUser(newUser);

    await db.saveAudit({
      id: randomUUID(),
      user_id: admin.id,
      action: 'create_user',
      target_type: 'user',
      target_id: newUser.id,
      details: { username: newUser.username, role: newUser.role, allowed_groups: newUser.allowed_groups },
      ts: Date.now()
    });

    return {
      id: newUser.id,
      username: newUser.username,
      role: newUser.role,
      name: newUser.name,
      email: newUser.email,
      allowed_groups: newUser.allowed_groups,
      totp_enabled: newUser.totp_enabled,
      created_at: newUser.created_at
    };
  });

  app.put('/api/v1/users/:id', async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;

    const { id } = req.params as { id: string };
    const targetUser = await db.getUserById(id);
    if (!targetUser) {
      reply.status(404).send({ error: 'User tidak ditemukan' });
      return;
    }

    const { username, role, name, email, allowed_groups } = req.body as any;

    const roleChanged = Boolean(role && role !== targetUser.role);
    if (roleChanged) {
      const validRoles = ['admin', 'contributor', 'user'];
      if (!validRoles.includes(role)) {
        reply.status(400).send({ error: 'Role tidak valid' });
        return;
      }
      if (targetUser.role === 'admin' && role !== 'admin') {
        const adminCount = (await db.listUsers()).filter((u) => u.role === 'admin').length;
        if (adminCount <= 1) {
          reply.status(400).send({ error: 'Tidak dapat mengubah role admin terakhir di sistem' });
          return;
        }
      }
      targetUser.role = role;
    }

    if (username && username.trim() !== targetUser.username) {
      const trimmed = username.trim();
      const existing = await db.getUserByUsername(trimmed);
      if (existing && existing.id !== targetUser.id) {
        reply.status(400).send({ error: `Username "${trimmed}" sudah digunakan.` });
        return;
      }
      targetUser.username = trimmed;
    }

    if (name !== undefined) targetUser.name = String(name).trim();
    if (email !== undefined) targetUser.email = String(email).trim();
    if (Array.isArray(allowed_groups)) targetUser.allowed_groups = allowed_groups.map(String);

    await db.saveUser(targetUser);
    if (roleChanged) {
      await authService.revokeAllUserSessions(targetUser.id);
    }

    await db.saveAudit({
      id: randomUUID(),
      user_id: admin.id,
      action: 'update_user',
      target_type: 'user',
      target_id: targetUser.id,
      details: { username: targetUser.username, role: targetUser.role, allowed_groups: targetUser.allowed_groups },
      ts: Date.now()
    });

    return {
      id: targetUser.id,
      username: targetUser.username,
      role: targetUser.role,
      name: targetUser.name,
      email: targetUser.email,
      allowed_groups: targetUser.allowed_groups || [],
      totp_enabled: targetUser.totp_enabled,
      created_at: targetUser.created_at
    };
  });

  app.delete('/api/v1/users/:id', async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;

    const { id } = req.params as { id: string };
    if (admin.id === id) {
      reply.status(400).send({ error: 'Anda tidak dapat menghapus akun Anda sendiri' });
      return;
    }

    const targetUser = await db.getUserById(id);
    if (!targetUser) {
      reply.status(404).send({ error: 'User tidak ditemukan' });
      return;
    }

    if (targetUser.role === 'admin') {
      const adminCount = (await db.listUsers()).filter((u) => u.role === 'admin').length;
      if (adminCount <= 1) {
        reply.status(400).send({ error: 'Tidak dapat menghapus admin terakhir di sistem' });
        return;
      }
    }

    await authService.revokeAllUserSessions(id);
    await db.deleteUser(id);

    await db.saveAudit({
      id: randomUUID(),
      user_id: admin.id,
      action: 'delete_user',
      target_type: 'user',
      target_id: id,
      details: { username: targetUser.username },
      ts: Date.now()
    });

    return { ok: true, message: `User "${targetUser.username}" berhasil dihapus` };
  });

  app.post('/api/v1/users/:id/reset-password', async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;

    const { id } = req.params as { id: string };
    const { new_password } = req.body as any;

    const targetUser = await db.getUserById(id);
    if (!targetUser) {
      reply.status(404).send({ error: 'User tidak ditemukan' });
      return;
    }

    const pwCheck = validatePasswordPolicy(String(new_password || ''), targetUser.username);
    if (!pwCheck.ok) {
      reply.status(400).send({ error: pwCheck.error || 'Kata sandi baru tidak memenuhi kebijakan keamanan' });
      return;
    }

    targetUser.password_hash = authService.hashPassword(String(new_password));
    targetUser.must_change_password = true;
    await db.saveUser(targetUser);
    await authService.revokeAllUserSessions(targetUser.id);

    await db.saveAudit({
      id: randomUUID(),
      user_id: admin.id,
      action: 'reset_password',
      target_type: 'user',
      target_id: targetUser.id,
      details: { username: targetUser.username },
      ts: Date.now()
    });

    return { ok: true, message: `Kata sandi untuk user "${targetUser.username}" berhasil di-reset.` };
  });

  // 4. Player (Node) Protocol Endpoints
  app.post('/api/v1/player/register', async (req, reply) => {
    const rl = registerRateLimiter.consume(req.ip || 'unknown');
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSeconds)).status(429).send({
        error: 'Terlalu banyak percobaan registrasi perangkat. Silakan coba lagi nanti.',
        code: 'rate_limited'
      });
      return;
    }
    if (!(await db.isHealthy())) {
      reply.header('Retry-After', '5').header('X-Server-Time', Date.now()).status(503).send({
        error: 'Database temporarily unavailable',
        code: 'service_unavailable',
        server_time: Date.now()
      });
      return;
    }
    const parse = pairingRegisterRequestSchema.safeParse(req.body);
    if (!parse.success) {
      reply.status(400).send({ error: 'Validation failed', details: parse.error.format() });
      return;
    }

    // S2-4: Jika enrollment_token disertakan, validasi & konsumsi sekali pakai/berumur -> auto-pair ke grup target
    if (parse.data.enrollment_token) {
      const consumed = enrollmentService.consumeToken(parse.data.enrollment_token);
      if (!consumed.valid || !consumed.tokenRecord) {
        reply.status(401).send({
          error: `Enrollment token tidak valid (${consumed.reason || 'invalid'})`,
          code: 'invalid_enrollment_token'
        });
        return;
      }
      const regRes = await pairingService.register(parse.data);
      const preferredName =
        parse.data.node_name ||
        (consumed.tokenRecord.name_prefix
          ? `${consumed.tokenRecord.name_prefix}-${regRes.device_id.slice(0, 6).toUpperCase()}`
          : `Screen-${regRes.device_id.slice(0, 6).toUpperCase()}`);
      const autoPaired = await pairingService.autoPairDeviceToGroup({
        deviceId: regRes.device_id,
        nodeName: preferredName,
        groupId: consumed.tokenRecord.group_id,
        pinVerifier: parse.data.pin_verifier
      });
      await manifestService.invalidateManifest(autoPaired.screen_id).catch(() => {});
      reply.status(201).send({
        ...regRes,
        auto_paired: true,
        ...autoPaired
      });
      return;
    }

    const res = await pairingService.register(parse.data);
    reply.status(201).send(res);
  });

  app.get('/api/v1/player/pairing/:device_id', async (req, reply) => {
    if (!(await db.isHealthy())) {
      reply.header('Retry-After', '5').header('X-Server-Time', Date.now()).status(503).send({
        error: 'Database temporarily unavailable',
        code: 'service_unavailable',
        server_time: Date.now()
      });
      return;
    }
    const { device_id } = req.params as { device_id: string };
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Poll ')) {
      reply.status(401).send({ error: 'Authorization: Poll <token> required' });
      return;
    }
    const pollToken = authHeader.slice(5).trim();
    const res = await pairingService.pollPairing(device_id, pollToken);
    return res;
  });

  // Authenticated Player REST Routes
  app.register(async (playerRoutes) => {
    playerRoutes.addHook('preHandler', deviceAuthMiddleware);

    // Manifest endpoint with ETag & If-None-Match support
    playerRoutes.get('/api/v1/player/manifest', async (req, reply) => {
      const device = (req as any).device;
      const screen = await db.getScreenByDeviceId(device.id);
      if (!screen) {
        reply.status(404).send({
          error: 'Device not paired to any active screen',
          code: 'device_not_paired',
          server_time: Date.now()
        });
        return;
      }

      const { manifest, etag } = await manifestService.getManifestForScreen(screen.id);
      const ifNoneMatch = req.headers['if-none-match'];

      if (ifNoneMatch && ifNoneMatch === etag) {
        reply.status(304).send();
        return;
      }

      reply.header('ETag', etag);
      return manifest;
    });

    // Asset streaming endpoint with Range support
    playerRoutes.get('/api/v1/player/assets/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const media = await db.getMediaById(id);
      if (!media) {
        reply.status(404).send({ error: 'Asset not found' });
        return;
      }

      const rangeHeader = req.headers['range'];
      const { stream, statusCode, headers } = mediaService.getAssetStream(media, rangeHeader);

      for (const [k, v] of Object.entries(headers)) {
        reply.header(k, v);
      }
      reply.status(statusCode);
      if (!stream) {
        return reply.send();
      }
      return reply.send(stream);
    });

    // Node status update (S1-8 + SK1-3 SC-10 strict Zod + JSON depth <= 8)
    playerRoutes.post('/api/v1/player/status', async (req, reply) => {
      const device = (req as any).device;
      if (!isJsonDepthAllowed(req.body)) {
        return reply.status(400).send({ error: 'Payload JSON terlalu dalam', code: 'invalid_payload' });
      }
      const parsed = playerStatusBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Payload status tidak valid', code: 'invalid_payload' });
      }
      const screen = await db.getScreenByDeviceId(device.id);
      const body = parsed.data;
      if (screen) {
        if (body.state) {
          screen.status = body.state;
        }
        screen.last_heartbeat_at = Date.now();
        screen.diagnostics = mergeScreenTelemetry(screen.diagnostics, body as any);
        await db.saveScreen(screen);
      }
      return { ok: true };
    });

    // Node event delivery (SK1-3 SC-09/SC-10 strict Zod + detail <= 4 KiB + depth <= 8)
    playerRoutes.post('/api/v1/player/events', async (req, reply) => {
      const device = (req as any).device;
      if (!isJsonDepthAllowed(req.body)) {
        return reply.status(400).send({ error: 'Payload JSON terlalu dalam', code: 'invalid_payload' });
      }
      const parsed = playerEventBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Payload event tidak valid', code: 'invalid_payload' });
      }
      const body = parsed.data;
      await db.saveEvent({
        id: body.id || randomUUID(),
        device_id: device.id,
        kind: body.kind,
        detail: body.detail || {},
        ts: body.ts || Date.now()
      });
      return { ok: true };
    });

    // Node screenshot / logs upload (SK1-3 SC-09/SC-10 strict Zod)
    playerRoutes.post('/api/v1/player/uploads', async (req, reply) => {
      const device = (req as any).device;
      if (!isJsonDepthAllowed(req.body)) {
        return reply.status(400).send({ error: 'Payload JSON terlalu dalam', code: 'invalid_payload' });
      }
      const parsed = playerUploadBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Payload upload tidak valid', code: 'invalid_payload' });
      }
      const body = parsed.data;
      if (body.type === 'screenshot' && body.data) {
        const screen = await db.getScreenByDeviceId(device.id);
        if (screen) {
          await db.saveScreenScreenshot(screen.id, String(body.data), body.captured_at || Date.now());
        }
      }
      return { ok: true, message: 'Upload received successfully' };
    });

    // Node diagnostic check
    playerRoutes.get('/api/v1/player/check', async (req, reply) => {
      const device = (req as any).device;
      const screen = await db.getScreenByDeviceId(device.id);
      return {
        server_time: Date.now(),
        device_id: device.id,
        screen_id: screen?.id || null,
        status: 'healthy'
      };
    });

    // S1-7: SSE fallback stream (Server -> Node) ketika WebSocket gagal 3x beruntun
    playerRoutes.get('/events', async (req, reply) => {
      const device = (req as any).device;
      reply.hijack();
      await realtimeService.handleSseConnection(device.id, req.raw, reply.raw);
    });
  });

  // 5. WebSocket Endpoint (SK1-3 / SC-06 / SC-18 / SEC-T27: tolak header Origin peramban & subprotokol asing)
  app.register(async (wsRoutes) => {
    wsRoutes.addHook('onRequest', async (req, reply) => {
      if (req.headers.origin) {
        reply.status(403).send({
          error: 'Browser Origin header is forbidden on /ws/player',
          code: 'ws_origin_forbidden'
        });
        return reply;
      }
      const protoHeader = req.headers['sec-websocket-protocol'];
      if (typeof protoHeader === 'string' && protoHeader.trim()) {
        const offered = protoHeader.split(',').map((s) => s.trim());
        if (!offered.includes('signage.v1')) {
          reply.status(400).send({
            error: 'Unsupported WebSocket subprotocol',
            code: 'unsupported_subprotocol'
          });
          return reply;
        }
      }
    });
    wsRoutes.get('/ws/player', { websocket: true }, (connection: any, req: any) => {
      const socket = connection.socket || connection;
      realtimeService.handleConnection(socket, req?.ip || 'unknown');
    });
  });

  // 6. Admin & CMS Endpoints
  app.get('/api/v1/config/fingerprint', async () => {
    return {
      ca_fingerprint: config.ROOT_CA_FINGERPRINT
    };
  });

  const refreshScreenManifests = async (screenIdOrAll?: string) => {
    const screensToRefresh = screenIdOrAll
      ? [await db.getScreenById(screenIdOrAll)].filter(Boolean)
      : await db.listScreens();
    for (const s of screensToRefresh) {
      if (s) {
        await manifestService.buildManifestForScreen(s);
        await realtimeService.notifyManifestChanged(s.id, `v-${Date.now()}`);
      }
    }
  };

  // Screens CRUD (SV-02 + per-group authorization + S1-8 diagnostics enrichment)
  app.get('/api/v1/screens', async (req) => {
    const user = getAuthUser(req)!;
    const accessible = (await db.listScreens()).filter((s) => canAccessScreen(user, s));
    return await enrichScreensWithDiagnostics(db, accessible);
  });

  app.post('/api/v1/screens', async (req) => {
    const body = req.body as any;
    const screenId = body.id || `screen-${randomUUID().slice(0, 8)}`;
    const screen = {
      id: screenId,
      name: body.name || `Layar ${screenId}`,
      group_id: body.group_id || null,
      group_key: body.group_key || 'general',
      playlist_id: body.playlist_id || null,
      orientation: body.orientation || 'landscape',
      timezone: body.timezone || 'Asia/Jakarta',
      critical: !!body.critical,
      status: 'offline' as const,
      created_at: Date.now()
    };
    await db.saveScreen(screen);
    await refreshScreenManifests(screen.id);
    return screen;
  });

  app.get('/api/v1/screens/:id', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    if (!canAccessScreen(user, screen)) {
      reply.status(403).send({ error: 'Akses ditolak: layar berada di luar grup izin Anda', code: 'forbidden' });
      return;
    }
    return await enrichScreenWithDiagnostics(db, screen);
  });

  app.get('/api/v1/screens/:id/screenshot', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    if (!canAccessScreen(user, screen)) {
      reply.status(403).send({ error: 'Akses ditolak: layar berada di luar grup izin Anda', code: 'forbidden' });
      return;
    }
    return {
      screen_id: screen.id,
      screen_name: screen.name,
      screenshot: await db.readScreenScreenshotDataUrl(screen.id),
      captured_at: screen.last_screenshot_at || null
    };
  });

  app.put('/api/v1/screens/:id', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    if (!canAccessScreen(user, screen)) {
      reply.status(403).send({ error: 'Akses ditolak: layar berada di luar grup izin Anda', code: 'forbidden' });
      return;
    }
    const body = req.body as any;
    if (body.group_id !== undefined && body.group_id !== screen.group_id) {
      if (!canAccessGroup(user, body.group_id)) {
        reply.status(403).send({ error: 'Akses ditolak: grup tujuan berada di luar grup izin Anda', code: 'forbidden' });
        return;
      }
      screen.group_id = body.group_id || null;
    }
    if (body.name !== undefined) screen.name = body.name;
    if (body.orientation !== undefined) screen.orientation = body.orientation;
    if (body.playlist_id !== undefined) screen.playlist_id = body.playlist_id || null;
    if (body.timezone !== undefined) screen.timezone = body.timezone;
    if (body.policy && typeof body.policy === 'object') {
      const basePolicy = screen.policy || {
        domain_allowlist: ['*'],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 80,
        free_space_min: '10%'
      };
      const nextPolicy = { ...basePolicy };
      if (body.policy.volume !== undefined) nextPolicy.volume = Number(body.policy.volume);
      if (body.policy.heartbeat_s !== undefined) nextPolicy.heartbeat_s = Number(body.policy.heartbeat_s);
      if (body.policy.power !== undefined) {
        if (body.policy.power === null) {
          delete (nextPolicy as any).power;
        } else {
          const parsedPower = powerPolicySchema.safeParse(body.policy.power);
          if (!parsedPower.success) {
            reply.status(400).send({
              error: 'policy.power tidak valid (wajib windows[{on: HH:MM, off: HH:MM, days?}] & tz)',
              details: parsedPower.error.flatten()
            });
            return;
          }
          nextPolicy.power = parsedPower.data;
        }
      }
      screen.policy = nextPolicy;
    }
    await db.saveScreen(screen);
    await refreshScreenManifests(screen.id);
    return screen;
  });

  app.delete('/api/v1/screens/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    await db.deleteScreen(id);
    return { ok: true, message: `Screen ${id} deleted` };
  });

  // Groups CRUD (SV-02 + per-group authorization)
  app.get('/api/v1/groups', async (req) => {
    const user = getAuthUser(req)!;
    return (await db.listGroups()).filter((g) => canAccessGroup(user, g.id));
  });

  app.post('/api/v1/groups', async (req, reply) => {
    const body = req.body as any;
    if (!body.name || !body.name.trim()) {
      reply.status(400).send({ error: 'Nama kelompok layar wajib diisi' });
      return;
    }
    const group = {
      id: body.id || `group-${randomUUID().slice(0, 8)}`,
      name: body.name.trim(),
      description: body.description || '',
      playlist_id: body.playlist_id || null,
      created_at: Date.now()
    };
    await db.saveGroup(group);
    return group;
  });

  app.get('/api/v1/groups/:id', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const group = await db.getGroupById(id);
    if (!group) {
      reply.status(404).send({ error: 'Group not found' });
      return;
    }
    if (!canAccessGroup(user, group.id)) {
      reply.status(403).send({ error: 'Akses ditolak: grup berada di luar izin Anda', code: 'forbidden' });
      return;
    }
    return group;
  });

  app.put('/api/v1/groups/:id', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const group = await db.getGroupById(id);
    if (!group) {
      reply.status(404).send({ error: 'Group not found' });
      return;
    }
    if (!canAccessGroup(user, group.id)) {
      reply.status(403).send({ error: 'Akses ditolak: grup berada di luar izin Anda', code: 'forbidden' });
      return;
    }
    const body = req.body as any;
    if (body.name !== undefined) group.name = body.name.trim();
    if (body.description !== undefined) group.description = body.description;
    if (body.playlist_id !== undefined) group.playlist_id = body.playlist_id || null;
    await db.saveGroup(group);

    // Refresh manifests of screens in this group
    for (const s of await db.listScreens()) {
      if (s.group_id === id) {
        await refreshScreenManifests(s.id);
      }
    }
    return group;
  });

  app.delete('/api/v1/groups/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const group = await db.getGroupById(id);
    if (!group) {
      reply.status(404).send({ error: 'Group not found' });
      return;
    }
    await db.deleteGroup(id);
    await refreshScreenManifests();
    return { ok: true, message: `Group ${id} deleted` };
  });

  // Reload all screens in a group
  app.post('/api/v1/groups/:id/reload', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const group = await db.getGroupById(id);
    if (!group) {
      reply.status(404).send({ error: 'Group not found' });
      return;
    }
    if (!canAccessGroup(user, group.id)) {
      reply.status(403).send({ error: 'Akses ditolak: grup berada di luar izin Anda', code: 'forbidden' });
      return;
    }
    const screens = (await db.listScreens()).filter((s) => s.group_id === id);
    let sentCount = 0;
    for (const screen of screens) {
      if (screen.device_id) {
        const sent = await realtimeService.sendCommand(screen.id, 'cmd.reload');
        if (sent) sentCount++;
      }
    }
    return {
      ok: true,
      group_id: id,
      total_screens: screens.length,
      sent_count: sentCount
    };
  });

  function normalizeAndValidatePlaylistItems(rawItems: unknown): { ok: true; items: any[] } | { ok: false; error: string } {
    if (!Array.isArray(rawItems)) return { ok: true, items: [] };
    const isIsoTimestamp = (val: unknown): val is string => {
      if (typeof val !== 'string' || !val.trim()) return false;
      const ms = Date.parse(val);
      return Number.isFinite(ms);
    };

    const normalized: any[] = [];
    for (let i = 0; i < rawItems.length; i++) {
      const it = rawItems[i];
      if (!it || typeof it !== 'object') {
        return { ok: false, error: `Item playlist #${i} tidak valid` };
      }
      const entry: any = {
        id: typeof it.id === 'string' && it.id.trim() ? it.id.trim() : `pi-${randomUUID().slice(0, 8)}`,
        media_id: String(it.media_id || '').trim(),
        duration: Number.isFinite(Number(it.duration)) && Number(it.duration) > 0 ? Number(it.duration) : 10,
        priority: Number.isFinite(Number(it.priority)) ? Math.trunc(Number(it.priority)) : 0
      };
      if (!entry.media_id) {
        return { ok: false, error: `Item playlist #${i} wajib memiliki media_id` };
      }

      if (it.valid_from !== undefined && it.valid_from !== null && it.valid_from !== '') {
        if (!isIsoTimestamp(it.valid_from)) {
          return { ok: false, error: `Item playlist #${i} memiliki valid_from tidak valid` };
        }
        entry.valid_from = it.valid_from.trim();
      }
      if (it.valid_to !== undefined && it.valid_to !== null && it.valid_to !== '') {
        if (!isIsoTimestamp(it.valid_to)) {
          return { ok: false, error: `Item playlist #${i} memiliki valid_to tidak valid` };
        }
        entry.valid_to = it.valid_to.trim();
      }
      if (entry.valid_from && entry.valid_to && Date.parse(entry.valid_from) > Date.parse(entry.valid_to)) {
        return { ok: false, error: `Item playlist #${i}: valid_from tidak boleh lebih besar dari valid_to` };
      }

      if (it.schedule !== undefined && it.schedule !== null) {
        if (typeof it.schedule !== 'object' || Array.isArray(it.schedule)) {
          return { ok: false, error: `Item playlist #${i} memiliki schedule tidak valid` };
        }
        const sched: Record<string, string> = {};
        if (it.schedule.rrule !== undefined && it.schedule.rrule !== null && String(it.schedule.rrule).trim() !== '') {
          const rruleStr = String(it.schedule.rrule).trim();
          if (!/FREQ=(DAILY|WEEKLY|HOURLY)/i.test(rruleStr)) {
            return { ok: false, error: `Item playlist #${i} memiliki schedule.rrule tidak valid` };
          }
          sched.rrule = rruleStr;
        }
        if (it.schedule.start !== undefined && it.schedule.start !== null && it.schedule.start !== '') {
          if (!isIsoTimestamp(it.schedule.start)) {
            return { ok: false, error: `Item playlist #${i} memiliki schedule.start tidak valid` };
          }
          sched.start = it.schedule.start.trim();
        }
        if (it.schedule.end !== undefined && it.schedule.end !== null && it.schedule.end !== '') {
          if (!isIsoTimestamp(it.schedule.end)) {
            return { ok: false, error: `Item playlist #${i} memiliki schedule.end tidak valid` };
          }
          sched.end = it.schedule.end.trim();
        }
        if (sched.start && sched.end && Date.parse(sched.start) > Date.parse(sched.end)) {
          return { ok: false, error: `Item playlist #${i}: schedule.start tidak boleh lebih besar dari schedule.end` };
        }
        if (Object.keys(sched).length > 0) {
          entry.schedule = sched;
        }
      }

      normalized.push(entry);
    }

    return { ok: true, items: normalized };
  }

  // Playlists CRUD
  app.get('/api/v1/playlists', async () => {
    return await db.listPlaylists();
  });

  app.post('/api/v1/playlists', async (req, reply) => {
    const body = req.body as any;
    if (!body.name || !body.name.trim()) {
      reply.status(400).send({ error: 'Nama playlist wajib diisi' });
      return;
    }
    const itemsRes = normalizeAndValidatePlaylistItems(body.items);
    if (!itemsRes.ok) {
      reply.status(400).send({ error: itemsRes.error });
      return;
    }
    const playlist = {
      id: body.id || `playlist-${randomUUID().slice(0, 8)}`,
      name: body.name.trim(),
      description: body.description || '',
      items: itemsRes.items,
      created_at: Date.now(),
      updated_at: Date.now()
    };
    await db.savePlaylist(playlist);
    await refreshScreenManifests();
    return playlist;
  });

  app.get('/api/v1/playlists/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const playlist = await db.getPlaylistById(id);
    if (!playlist) {
      reply.status(404).send({ error: 'Playlist not found' });
      return;
    }
    return playlist;
  });

  app.put('/api/v1/playlists/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const playlist = await db.getPlaylistById(id);
    if (!playlist) {
      reply.status(404).send({ error: 'Playlist not found' });
      return;
    }
    const body = req.body as any;
    if (body.name !== undefined) playlist.name = body.name.trim();
    if (body.description !== undefined) playlist.description = body.description;
    if (body.items !== undefined) {
      const itemsRes = normalizeAndValidatePlaylistItems(body.items);
      if (!itemsRes.ok) {
        reply.status(400).send({ error: itemsRes.error });
        return;
      }
      playlist.items = itemsRes.items;
    }
    playlist.updated_at = Date.now();
    await db.savePlaylist(playlist);
    await refreshScreenManifests();
    return playlist;
  });

  app.delete('/api/v1/playlists/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const playlist = await db.getPlaylistById(id);
    if (!playlist) {
      reply.status(404).send({ error: 'Playlist not found' });
      return;
    }
    await db.deletePlaylist(id);
    await refreshScreenManifests();
    return { ok: true, message: `Playlist ${id} deleted` };
  });

  // SK1-5 / SC-17: Pratinjau sidik jari kunci perangkat sebelum Admin menekan "Pasangkan"
  app.get('/api/v1/pairing/:code/fingerprint', async (req, reply) => {
    const rl = pairRateLimiter.consume(req.ip || 'unknown');
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSeconds)).status(429).send({
        error: 'Terlalu banyak percobaan lookup pairing. Silakan coba lagi nanti.',
        code: 'rate_limited'
      });
      return;
    }
    const { code } = req.params as { code: string };
    const info = await pairingService.lookupPairingFingerprint(code);
    if (!info) {
      reply.status(404).send({ error: 'Kode pairing tidak ditemukan atau telah kedaluwarsa' });
      return;
    }
    return info;
  });

  app.post('/api/v1/screens/:id/pair', async (req, reply) => {
    const user = getAuthUser(req);
    const rl = pairRateLimiter.consume(req.ip || 'unknown');
    if (!rl.allowed) {
      reply.header('Retry-After', String(rl.retryAfterSeconds)).status(429).send({
        error: 'Terlalu banyak percobaan pairing. Silakan coba lagi nanti.',
        code: 'rate_limited'
      });
      return;
    }
    const { id } = req.params as { id: string };
    const { code, fingerprint } = (req.body || {}) as { code?: string; fingerprint?: string };
    if (!code) {
      reply.status(400).send({ error: 'Pairing code required' });
      return;
    }
    const res = await pairingService.pairWithCodeOrToken(id, code, fingerprint);
    if (!res.success) {
      reply.status(400).send({ error: res.error, code: res.code });
      return;
    }
    if (user) {
      await db.saveAudit({
        id: randomUUID(),
        user_id: user.id,
        action: 'screen.pair',
        target_type: 'screen',
        target_id: id,
        details: { key_fingerprint: res.key_fingerprint || null },
        ts: Date.now()
      });
    }
    await refreshScreenManifests(id);
    return { ok: true, message: 'Screen paired successfully', key_fingerprint: res.key_fingerprint };
  });

  app.post('/api/v1/screens/:id/unpair', async (req, reply) => {
    const user = getAuthUser(req);
    const { id } = req.params as { id: string };
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    const revokedDeviceId = screen.device_id;
    if (revokedDeviceId) {
      await pairingService.revokeDevice(revokedDeviceId);
      // SK1-5 / SC-15 / SEC-T29: Tutup WS & SSE seketika (<= 2 dtk) dengan bye{revoked}
      realtimeService.disconnectDevice(revokedDeviceId, 'revoked');
    }
    screen.device_id = null;
    screen.status = 'offline';
    await db.saveScreen(screen);
    if (user) {
      await db.saveAudit({
        id: randomUUID(),
        user_id: user.id,
        action: 'screen.unpair',
        target_type: 'screen',
        target_id: id,
        details: { device_id: revokedDeviceId || null },
        ts: Date.now()
      });
    }
    await refreshScreenManifests(id);
    return { ok: true, message: 'Screen unpaired successfully' };
  });

  // SK1-5 / SC-15: Rotasi token perangkat (90 hari / on-demand Admin) melalui perintah bertanda tangan cmd.token.rotate
  app.post('/api/v1/screens/:id/rotate-token', async (req, reply) => {
    const user = getAuthUser(req);
    const { id } = req.params as { id: string };
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    if (!screen.device_id) {
      reply.status(400).send({ error: 'Layar belum dipasangkan dengan perangkat player' });
      return;
    }
    const rotated = await pairingService.rotateDeviceToken(screen.device_id);
    if (!rotated) {
      reply.status(400).send({ error: 'Perangkat tidak ditemukan atau telah dicabut' });
      return;
    }
    const sent = await realtimeService.sendCommand(screen.id, 'cmd.token.rotate', {
      new_token: rotated.newToken,
      grace_expires_at: rotated.graceExpiresAt
    });
    if (user) {
      await db.saveAudit({
        id: randomUUID(),
        user_id: user.id,
        action: 'device.token.rotate',
        target_type: 'device',
        target_id: screen.device_id,
        details: { screen_id: screen.id, sent, grace_expires_at: rotated.graceExpiresAt },
        ts: Date.now()
      });
    }
    return { ok: true, sent, grace_expires_at: rotated.graceExpiresAt };
  });

  app.post('/api/v1/screens/:id/commands', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const { cmd, params } = req.body as { cmd: string; params?: any };
    if (!cmd) {
      reply.status(400).send({ error: 'Command required' });
      return;
    }
    const screen = await db.getScreenById(id);
    if (!screen) {
      reply.status(404).send({ error: 'Screen not found' });
      return;
    }
    if (!canAccessScreen(user, screen)) {
      reply.status(403).send({ error: 'Akses ditolak: layar berada di luar grup izin Anda', code: 'forbidden' });
      return;
    }
    // SV-02: Hanya perintah ringan (reload/screenshot/check) yang boleh dikirim Kontributor
    if (user.role !== 'admin' && !isLightCommand(cmd)) {
      reply.status(403).send({ error: 'Akses ditolak: perintah berdampak hanya dapat dikirim oleh Admin', code: 'forbidden' });
      return;
    }
    if (!screen.device_id) {
      reply.status(400).send({ error: 'Layar belum dipasangkan dengan perangkat player' });
      return;
    }
    // S2-3: Validasi ketat parameter perintah cmd.power
    if (cmd === 'cmd.power') {
      const state = params?.state;
      if (state !== 'on' && state !== 'standby') {
        reply.status(400).send({ error: 'cmd.power wajib menyertakan params.state ("on" atau "standby")' });
        return;
      }
    }
    const sent = await realtimeService.sendCommand(id, cmd, params || {});
    return { ok: true, sent, screen_status: screen.status };
  });

  app.get('/api/v1/media', async () => {
    return await db.listMedia();
  });

  app.post('/api/v1/media/upload', async (req, reply) => {
    const user = getAuthUser(req)!;
    const data = await req.file();
    if (!data) {
      reply.status(400).send({ error: 'No file uploaded', code: 'no_file' });
      return;
    }
    try {
      const media = await mediaService.saveUploadedStream(data.filename, data.file, user.id);

      // Refresh all screen manifests to immediately include new media
      await refreshScreenManifests();

      return media;
    } catch (err) {
      if (err instanceof UploadValidationError) {
        reply.status(err.statusCode).send({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof PathTraversalError) {
        reply.status(403).send({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });

  app.delete('/api/v1/media/:id', async (req, reply) => {
    const user = getAuthUser(req)!;
    const { id } = req.params as { id: string };
    const media = await db.getMediaById(id);
    if (!media) {
      reply.status(404).send({ error: 'Media not found' });
      return;
    }
    if (!canDeleteMedia(user, media)) {
      reply.status(403).send({ error: 'Akses ditolak: Kontributor hanya dapat menghapus media miliknya sendiri', code: 'forbidden' });
      return;
    }
    await db.deleteMedia(id);
    await refreshScreenManifests();
    return { ok: true, message: `Media ${id} deleted` };
  });

  app.get('/api/v1/audit', async () => {
    return await db.listAudit();
  });

  // SK1-6 / SV-20 / SEC-T12: Verifikasi integritas rantai hash audit_log
  app.get('/api/v1/audit/verify', async () => {
    const records = await db.listAudit();
    const result = verifyAuditChain(records);
    if (!result.ok) {
      securityMonitor.recordEvent('audit_chain_tampered', {
        detail: { brokenIndex: result.brokenIndex, brokenId: result.brokenId, reason: result.reason }
      });
    }
    return result;
  });

  // SK1-6 / SV-21 / SC-21: Peringatan keamanan & event keamanan terbaru (Admin only)
  app.get('/api/v1/security/alerts', async () => {
    const records = await db.listAudit();
    const auditChain = verifyAuditChain(records);
    const securityAlerts = securityMonitor.evaluateAlerts(auditChain);
    return {
      generated_at: Date.now(),
      audit_chain: auditChain,
      security_alerts: securityAlerts,
      recent_events: securityMonitor.listRecentEvents(100)
    };
  });

  app.get('/api/v1/audit/me', async (req) => {
    const user = getAuthUser(req)!;
    return (await db.listAudit()).filter((a) => a.user_id === user.id);
  });

  app.get('/api/v1/proofofplay', async (req) => {
    const user = getAuthUser(req)!;
    if (user.role === 'admin') {
      return await db.listProofOfPlay();
    }
    const allowedScreenIds = new Set(
      (await db.listScreens())
        .filter((s) => canAccessScreen(user, s))
        .map((s) => s.id)
    );
    return (await db.listProofOfPlay()).filter((p) => allowedScreenIds.has(p.screen_id));
  });

  // S2-5: Pelaporan & Aturan Peringatan (offline > X menit, disk_low, watchdog_restart, update_rollback)
  app.get('/api/v1/alerts', async (req) => {
    const user = getAuthUser(req)!;
    const allScreens = await db.listScreens();
    const visibleScreens =
      user.role === 'admin' ? allScreens : allScreens.filter((s) => canAccessScreen(user, s));
    const events = await db.listEvents();
    return alertingService.evaluateAlerts(visibleScreens, events);
  });

  app.get('/api/v1/alerts/rules', async () => {
    return alertingService.getRules();
  });

  app.put('/api/v1/alerts/rules', async (req, reply) => {
    const user = await getSessionUser(req);
    const body = (req.body || {}) as any;
    try {
      const updated = alertingService.updateRules(body);
      if (user) {
        await db.saveAudit({
          id: randomUUID(),
          user_id: user.id,
          action: 'alerts.rules.update',
          target_type: 'alert_rules',
          target_id: 'default',
          details: updated,
          ts: Date.now()
        });
      }
      return updated;
    } catch (err: any) {
      if (err instanceof AlertRulesValidationError) {
        return reply.status(400).send({ error: err.message });
      }
      return reply.status(400).send({ error: err?.message || 'Aturan peringatan tidak valid' });
    }
  });

  // SK1-7 / SC-19 / SC-20: Pengelolaan & rotasi kunci penandatangan server (Admin only)
  app.get('/api/v1/keys', async () => {
    return {
      active_kid: keyService.getKeyInfo().kid,
      keys: keyService.listKeyMetadata()
    };
  });

  app.post('/api/v1/keys/rotate', async (req, reply) => {
    const user = getAuthUser(req);
    const body = (req.body || {}) as { action?: string; overlap_days?: number };
    const action = String(body.action || 'stage').trim();
    try {
      if (action === 'stage') {
        const res = keyService.stageKeyRotation(body.overlap_days ?? 30);
        await refreshScreenManifests();
        if (user) {
          await db.saveAudit({
            id: randomUUID(),
            user_id: user.id,
            action: 'signing_key.stage',
            target_type: 'signing_key',
            target_id: res.stagedKid,
            details: { active_kid: res.activeKid, overlap_until: res.overlapUntil },
            ts: Date.now()
          });
        }
        return {
          ok: true,
          action: 'stage',
          active_kid: res.activeKid,
          staged_kid: res.stagedKid,
          overlap_until: res.overlapUntil
        };
      }
      if (action === 'promote') {
        const res = keyService.promoteStagedKey();
        await refreshScreenManifests();
        if (user) {
          await db.saveAudit({
            id: randomUUID(),
            user_id: user.id,
            action: 'signing_key.promote',
            target_type: 'signing_key',
            target_id: res.activeKid,
            details: { previous_kid: res.previousKid },
            ts: Date.now()
          });
        }
        return {
          ok: true,
          action: 'promote',
          previous_kid: res.previousKid,
          active_kid: res.activeKid
        };
      }
      if (action === 'compromise') {
        const res = keyService.compromiseRotate();
        await refreshScreenManifests();
        if (user) {
          await db.saveAudit({
            id: randomUUID(),
            user_id: user.id,
            action: 'signing_key.compromise_rotate',
            target_type: 'signing_key',
            target_id: res.activeKid,
            details: { revoked_kids: res.revokedKids },
            ts: Date.now()
          });
        }
        return {
          ok: true,
          action: 'compromise',
          revoked_kids: res.revokedKids,
          active_kid: res.activeKid
        };
      }
      return reply.status(400).send({ error: 'action wajib salah satu dari: stage, promote, compromise' });
    } catch (err: any) {
      return reply.status(400).send({ error: err?.message || 'Gagal merotasi kunci penandatangan' });
    }
  });

  app.setNotFoundHandler((req, reply) => {
    const rawPathOnly = (req.raw.url || '').split('?')[0];
    if (rawPathOnly.includes('..') || /%2e/i.test(rawPathOnly) || /%00/i.test(rawPathOnly)) {
      return reply.status(403).send({
        error: 'Invalid path',
        code: 'path_traversal'
      });
    }
    const accept = req.headers.accept || '';
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/') && accept.includes('text/html') && cmsDistPath) {
      const indexFile = safeJoinExistingFile(cmsDistPath, 'index.html');
      if (indexFile) {
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .type('text/html; charset=utf-8')
          .send(createReadStream(indexFile));
      }
    }
    return reply.status(404).send({
      message: `Route ${req.method}:${req.url} not found`,
      error: 'Not Found',
      statusCode: 404
    });
  });

  return app;
}
