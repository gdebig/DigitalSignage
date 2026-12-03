import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, readdirSync, readFileSync, statSync, chmodSync } from 'node:fs';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatRestStringToSign, signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';

const execFileAsync = promisify(execFile);

/**
 * SEC-T01 — Matriks Akses Otomatis (SV-01 Default-Tolak + SV-02 RBAC + Izin Grup)
 * Referensi: docs/SECURITY.md §3.1 & §5, docs/IMPLEMENTATION_PLAN.md SK0-1.
 */
describe('SEC-T01: Default-Deny Route Access & RBAC Matrix (SV-01 / SV-02)', () => {
  let app: FastifyInstance;
  let tempDir: string;

  let adminHeaders: Record<string, string>;
  let contributorHeaders: Record<string, string>;
  let userHeaders: Record<string, string>;

  const ALLOWED_GROUP_ID = 'group-sec-allowed';
  const DENIED_GROUP_ID = 'group-sec-denied';
  const ALLOWED_SCREEN_ID = 'screen-sec-allowed';
  const DENIED_SCREEN_ID = 'screen-sec-denied';
  const PLAYLIST_ID = 'playlist-sec-1';
  let ownMediaId: string;
  let otherMediaId: string;
  let contributorId: string;
  let observerId: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'signage-sec-t01-'));
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: tempDir,
      COOKIE_SECRET: 'sec-t01-test-secret-at-least-32-chars-long'
    });
    app = buildApp(config);
    await app.ready();

    const db = (app as any).db;
    const authService = (app as any).authService;
    const mediaService = (app as any).mediaService;

    // Seed two groups
    db.saveGroup({
      id: ALLOWED_GROUP_ID,
      name: 'Allowed Group',
      description: 'Group permitted for contributor & observer',
      playlist_id: null,
      created_at: Date.now()
    });
    db.saveGroup({
      id: DENIED_GROUP_ID,
      name: 'Denied Group',
      description: 'Group restricted to admin only',
      playlist_id: null,
      created_at: Date.now()
    });

    // Seed two screens (one in each group, both paired with dummy device_ids for command testing)
    db.saveScreen({
      id: ALLOWED_SCREEN_ID,
      name: 'Allowed Screen',
      group_id: ALLOWED_GROUP_ID,
      group_key: 'allowed',
      playlist_id: null,
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      device_id: 'dev-sec-allowed',
      status: 'offline',
      created_at: Date.now()
    });
    db.saveScreen({
      id: DENIED_SCREEN_ID,
      name: 'Denied Screen',
      group_id: DENIED_GROUP_ID,
      group_key: 'denied',
      playlist_id: null,
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      device_id: 'dev-sec-denied',
      status: 'offline',
      created_at: Date.now()
    });

    // Seed playlist
    db.savePlaylist({
      id: PLAYLIST_ID,
      name: 'Security Test Playlist',
      description: '',
      items: [],
      created_at: Date.now(),
      updated_at: Date.now()
    });

    // Seed contributor & observer users with allowed_groups = [ALLOWED_GROUP_ID]
    contributorId = 'usr-sec-contributor';
    db.saveUser({
      id: contributorId,
      username: 'sec_contributor',
      password_hash: authService.hashPassword('ContribPass123!'),
      role: 'contributor',
      name: 'Security Contributor',
      allowed_groups: [ALLOWED_GROUP_ID],
      totp_enabled: false,
      created_at: Date.now()
    });

    observerId = 'usr-sec-user';
    db.saveUser({
      id: observerId,
      username: 'sec_user',
      password_hash: authService.hashPassword('ObserverPass123!'),
      role: 'user',
      name: 'Security Observer',
      allowed_groups: [ALLOWED_GROUP_ID],
      totp_enabled: false,
      created_at: Date.now()
    });

    // Seed media items (one owned by contributor, one owned by admin)
    const ownMedia = mediaService.saveUploadedBuffer('own.mp4', Buffer.from('own-media'), 'video/mp4', contributorId);
    ownMediaId = ownMedia.id;
    const otherMedia = mediaService.saveUploadedBuffer('other.mp4', Buffer.from('other-media'), 'video/mp4', 'usr-admin-01');
    otherMediaId = otherMedia.id;

    // Seed audit entries for admin & observer
    db.saveAudit({
      id: 'aud-admin-1',
      user_id: 'usr-admin-01',
      action: 'admin_action',
      target_type: 'system',
      target_id: 'sys',
      details: {},
      ts: Date.now()
    });
    db.saveAudit({
      id: 'aud-user-1',
      user_id: observerId,
      action: 'user_login',
      target_type: 'user',
      target_id: observerId,
      details: {},
      ts: Date.now()
    });

    // Login all three roles (__Host-session + X-CSRF-Token)
    const login = async (username: string, password: string): Promise<Record<string, string>> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username, password }
      });
      expect(res.statusCode).toBe(200);
      const cookie = res.cookies.find((c: any) => c.name === '__Host-session');
      expect(cookie).toBeDefined();
      const csrfToken = res.json().csrf_token;
      expect(csrfToken).toBeDefined();
      return {
        cookie: `__Host-session=${cookie!.value}`,
        'x-csrf-token': csrfToken
      };
    };

    adminHeaders = await login('admin', 'Admin123456!');
    contributorHeaders = await login('sec_contributor', 'ContribPass123!');
    userHeaders = await login('sec_user', 'ObserverPass123!');
  });

  afterAll(async () => {
    (app as any).realtimeService.close();
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('1. Route Registry Completeness & Default-Deny Unregistered Routes (SV-01)', () => {
    it('registers EVERY route in app.ts inside routeAccess policy table', () => {
      const assertFn = (app as any).assertAllRoutesRegistered;
      expect(typeof assertFn).toBe('function');
      expect(() => assertFn()).not.toThrow();
    });

    it('fails validation AND blocks unregistered routes with 403 even for Admin', async () => {
      const testConfig = loadConfig({
        PORT: '0',
        NODE_ENV: 'test',
        STORAGE_DIR: mkdtempSync(join(tmpdir(), 'signage-sec-unreg-')),
        COOKIE_SECRET: 'sec-t01-unreg-secret-at-least-32-chars'
      });
      const testApp = buildApp(testConfig);
      // Deliberately register an unlisted route
      testApp.get('/api/v1/secret-unregistered-route', async () => ({ leaked: true }));
      await testApp.ready();

      try {
        // 1. Registry check MUST fail (build/CI gate)
        const assertFn = (testApp as any).assertAllRoutesRegistered;
        expect(typeof assertFn).toBe('function');
        expect(() => assertFn()).toThrow(/secret-unregistered-route/);

        // 2. Runtime onRequest hook MUST deny with 403 even when authenticated as Admin
        const loginRes = await testApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { username: 'admin', password: 'Admin123456!' }
        });
        const cookie = `__Host-session=${loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value}`;

        const resAnon = await testApp.inject({ method: 'GET', url: '/api/v1/secret-unregistered-route' });
        expect(resAnon.statusCode).toBe(403);

        const resAdmin = await testApp.inject({
          method: 'GET',
          url: '/api/v1/secret-unregistered-route',
          headers: { cookie }
        });
        expect(resAdmin.statusCode).toBe(403);
      } finally {
        (testApp as any).realtimeService.close();
        await testApp.close();
      }
    });
  });

  describe('2. Unauthenticated Access: All Non-Public Routes Return 401 (SV-01)', () => {
    const protectedCmsRoutes: Array<{ method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: any }> = [
      { method: 'GET', url: '/metrics' },
      { method: 'GET', url: '/api/v1/auth/me' },
      { method: 'PUT', url: '/api/v1/auth/profile', payload: { name: 'Hacker' } },
      { method: 'POST', url: '/api/v1/auth/logout' },
      { method: 'GET', url: '/api/v1/users' },
      { method: 'POST', url: '/api/v1/users', payload: { username: 'x', password: 'password123' } },
      { method: 'PUT', url: '/api/v1/users/usr-admin-01', payload: { name: 'x' } },
      { method: 'DELETE', url: '/api/v1/users/usr-admin-01' },
      { method: 'POST', url: '/api/v1/users/usr-admin-01/reset-password', payload: { new_password: 'password123' } },
      { method: 'GET', url: '/api/v1/screens' },
      { method: 'POST', url: '/api/v1/screens', payload: { name: 'Rogue Screen' } },
      { method: 'GET', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}` },
      { method: 'GET', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/screenshot` },
      { method: 'PUT', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}`, payload: { name: 'Hacked' } },
      { method: 'DELETE', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}` },
      { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/pair`, payload: { code: 'AAAAAA' } },
      { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/unpair` },
      { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/commands`, payload: { cmd: 'cmd.reload' } },
      { method: 'GET', url: '/api/v1/groups' },
      { method: 'POST', url: '/api/v1/groups', payload: { name: 'Rogue Group' } },
      { method: 'GET', url: `/api/v1/groups/${ALLOWED_GROUP_ID}` },
      { method: 'PUT', url: `/api/v1/groups/${ALLOWED_GROUP_ID}`, payload: { name: 'Hacked' } },
      { method: 'DELETE', url: `/api/v1/groups/${ALLOWED_GROUP_ID}` },
      { method: 'POST', url: `/api/v1/groups/${ALLOWED_GROUP_ID}/reload` },
      { method: 'GET', url: '/api/v1/playlists' },
      { method: 'POST', url: '/api/v1/playlists', payload: { name: 'Rogue PL' } },
      { method: 'GET', url: `/api/v1/playlists/${PLAYLIST_ID}` },
      { method: 'PUT', url: `/api/v1/playlists/${PLAYLIST_ID}`, payload: { name: 'Hacked PL' } },
      { method: 'DELETE', url: `/api/v1/playlists/${PLAYLIST_ID}` },
      { method: 'GET', url: '/api/v1/media' },
      { method: 'POST', url: '/api/v1/media/upload' },
      { method: 'DELETE', url: '/api/v1/media/any-id' },
      { method: 'GET', url: '/api/v1/audit' },
      { method: 'GET', url: '/api/v1/audit/me' },
      { method: 'GET', url: '/api/v1/proofofplay' }
    ];

    for (const route of protectedCmsRoutes) {
      it(`rejects unauthenticated ${route.method} ${route.url} with 401`, async () => {
        const res = await app.inject({
          method: route.method,
          url: route.url,
          payload: route.payload
        });
        expect(res.statusCode).toBe(401);
      });
    }

    const deviceRoutes: Array<{ method: 'GET' | 'POST'; url: string }> = [
      { method: 'GET', url: '/api/v1/player/manifest' },
      { method: 'GET', url: '/api/v1/player/assets/nonexistent' },
      { method: 'POST', url: '/api/v1/player/status' },
      { method: 'POST', url: '/api/v1/player/events' },
      { method: 'POST', url: '/api/v1/player/uploads' },
      { method: 'GET', url: '/api/v1/player/check' }
    ];

    for (const route of deviceRoutes) {
      it(`rejects unsigned device ${route.method} ${route.url} with 401`, async () => {
        const res = await app.inject({ method: route.method, url: route.url });
        expect(res.statusCode).toBe(401);
      });
    }

    it('allows only explicitly public routes without session', async () => {
      const publicChecks = [
        '/healthz',
        '/api/v1/config/fingerprint',
        '/api/v1/auth/captcha',
        '/',
        '/updates/linux-x86_64/latest'
      ];
      for (const url of publicChecks) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).not.toBe(401);
        expect(res.statusCode).not.toBe(403);
      }
    });
  });

  describe('3. RBAC Matrix: User (Observer) Role (SV-02)', () => {
    it('allows reading screens/groups ONLY within allowed_groups and own audit', async () => {
      const screensRes = await app.inject({ method: 'GET', url: '/api/v1/screens', headers: userHeaders });
      expect(screensRes.statusCode).toBe(200);
      const screens = screensRes.json();
      expect(screens.some((s: any) => s.id === ALLOWED_SCREEN_ID)).toBe(true);
      expect(screens.some((s: any) => s.id === DENIED_SCREEN_ID)).toBe(false);

      const allowedScreenRes = await app.inject({
        method: 'GET',
        url: `/api/v1/screens/${ALLOWED_SCREEN_ID}`,
        headers: userHeaders
      });
      expect(allowedScreenRes.statusCode).toBe(200);

      const deniedScreenRes = await app.inject({
        method: 'GET',
        url: `/api/v1/screens/${DENIED_SCREEN_ID}`,
        headers: userHeaders
      });
      expect(deniedScreenRes.statusCode).toBe(403);

      const allowedScreenshotRes = await app.inject({
        method: 'GET',
        url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/screenshot`,
        headers: userHeaders
      });
      expect(allowedScreenshotRes.statusCode).toBe(200);

      const deniedScreenshotRes = await app.inject({
        method: 'GET',
        url: `/api/v1/screens/${DENIED_SCREEN_ID}/screenshot`,
        headers: userHeaders
      });
      expect(deniedScreenshotRes.statusCode).toBe(403);

      const ownAuditRes = await app.inject({ method: 'GET', url: '/api/v1/audit/me', headers: userHeaders });
      expect(ownAuditRes.statusCode).toBe(200);
      const ownAudit = ownAuditRes.json();
      expect(ownAudit.every((a: any) => a.user_id === observerId)).toBe(true);
    });

    it('forbids User from full audit, /metrics, users, and ALL mutations/commands', async () => {
      const forbiddenForUser: Array<{ method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: any }> = [
        { method: 'GET', url: '/metrics' },
        { method: 'GET', url: '/api/v1/audit' },
        { method: 'GET', url: '/api/v1/users' },
        { method: 'POST', url: '/api/v1/screens', payload: { name: 'X' } },
        { method: 'PUT', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}`, payload: { name: 'X' } },
        { method: 'DELETE', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}` },
        { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/pair`, payload: { code: '123456' } },
        { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/unpair` },
        { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/commands`, payload: { cmd: 'cmd.reload' } },
        { method: 'POST', url: '/api/v1/groups', payload: { name: 'X' } },
        { method: 'PUT', url: `/api/v1/groups/${ALLOWED_GROUP_ID}`, payload: { name: 'X' } },
        { method: 'DELETE', url: `/api/v1/groups/${ALLOWED_GROUP_ID}` },
        { method: 'POST', url: `/api/v1/groups/${ALLOWED_GROUP_ID}/reload` },
        { method: 'POST', url: '/api/v1/playlists', payload: { name: 'X' } },
        { method: 'PUT', url: `/api/v1/playlists/${PLAYLIST_ID}`, payload: { name: 'X' } },
        { method: 'DELETE', url: `/api/v1/playlists/${PLAYLIST_ID}` },
        { method: 'POST', url: '/api/v1/media/upload' },
        { method: 'DELETE', url: `/api/v1/media/${ownMediaId}` }
      ];

      for (const req of forbiddenForUser) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: userHeaders,
          payload: req.payload
        });
        expect(res.statusCode).toBe(403);
      }
    });
  });

  describe('4. RBAC Matrix: Contributor Role + Group Scope + Media Ownership + Light vs Impactful Commands (SV-02)', () => {
    it('allows Contributor to publish/update & run light commands ONLY on allowed group', async () => {
      const putAllowedScreen = await app.inject({
        method: 'PUT',
        url: `/api/v1/screens/${ALLOWED_SCREEN_ID}`,
        headers: contributorHeaders,
        payload: { playlist_id: PLAYLIST_ID }
      });
      expect(putAllowedScreen.statusCode).toBe(200);

      const putAllowedGroup = await app.inject({
        method: 'PUT',
        url: `/api/v1/groups/${ALLOWED_GROUP_ID}`,
        headers: contributorHeaders,
        payload: { playlist_id: PLAYLIST_ID }
      });
      expect(putAllowedGroup.statusCode).toBe(200);

      const reloadAllowedGroup = await app.inject({
        method: 'POST',
        url: `/api/v1/groups/${ALLOWED_GROUP_ID}/reload`,
        headers: contributorHeaders
      });
      expect(reloadAllowedGroup.statusCode).toBe(200);

      for (const lightCmd of ['cmd.reload', 'cmd.screenshot', 'cmd.check']) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/commands`,
          headers: contributorHeaders,
          payload: { cmd: lightCmd }
        });
        expect(res.statusCode).toBe(200);
      }
    });

    it('forbids Contributor from accessing/mutating screens or groups OUTSIDE allowed_groups', async () => {
      const deniedChecks: Array<{ method: 'GET' | 'PUT' | 'POST'; url: string; payload?: any }> = [
        { method: 'GET', url: `/api/v1/screens/${DENIED_SCREEN_ID}` },
        { method: 'PUT', url: `/api/v1/screens/${DENIED_SCREEN_ID}`, payload: { playlist_id: PLAYLIST_ID } },
        { method: 'POST', url: `/api/v1/screens/${DENIED_SCREEN_ID}/commands`, payload: { cmd: 'cmd.reload' } },
        { method: 'GET', url: `/api/v1/groups/${DENIED_GROUP_ID}` },
        { method: 'PUT', url: `/api/v1/groups/${DENIED_GROUP_ID}`, payload: { playlist_id: PLAYLIST_ID } },
        { method: 'POST', url: `/api/v1/groups/${DENIED_GROUP_ID}/reload` }
      ];

      for (const req of deniedChecks) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: contributorHeaders,
          payload: req.payload
        });
        expect(res.statusCode).toBe(403);
      }
    });

    it('forbids Contributor from impactful commands, pair/unpair, deleting screens/groups, /users, /audit, /metrics', async () => {
      for (const impactfulCmd of ['cmd.reset', 'cmd.migrate', 'cmd.reboot', 'cmd.token.rotate', 'cmd.freeze']) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/commands`,
          headers: contributorHeaders,
          payload: { cmd: impactfulCmd }
        });
        expect(res.statusCode).toBe(403);
      }

      const adminOnlyChecks: Array<{ method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: any }> = [
        { method: 'GET', url: '/metrics' },
        { method: 'GET', url: '/api/v1/audit' },
        { method: 'GET', url: '/api/v1/users' },
        { method: 'POST', url: '/api/v1/screens', payload: { name: 'New' } },
        { method: 'DELETE', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}` },
        { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/pair`, payload: { code: '123456' } },
        { method: 'POST', url: `/api/v1/screens/${ALLOWED_SCREEN_ID}/unpair` },
        { method: 'POST', url: '/api/v1/groups', payload: { name: 'New Group' } },
        { method: 'DELETE', url: `/api/v1/groups/${ALLOWED_GROUP_ID}` }
      ];

      for (const req of adminOnlyChecks) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          headers: contributorHeaders,
          payload: req.payload
        });
        expect(res.statusCode).toBe(403);
      }
    });

    it('enforces media deletion ownership for Contributor (own=200, others=403)', async () => {
      const delOther = await app.inject({
        method: 'DELETE',
        url: `/api/v1/media/${otherMediaId}`,
        headers: contributorHeaders
      });
      expect(delOther.statusCode).toBe(403);

      const delOwn = await app.inject({
        method: 'DELETE',
        url: `/api/v1/media/${ownMediaId}`,
        headers: contributorHeaders
      });
      expect(delOwn.statusCode).toBe(200);
    });
  });

  describe('5. RBAC Matrix: Admin Role (SV-02)', () => {
    it('allows Admin full access to metrics, full audit, users, all groups, impactful commands, and deleting any media', async () => {
      const metricsRes = await app.inject({ method: 'GET', url: '/metrics', headers: adminHeaders });
      expect(metricsRes.statusCode).toBe(200);

      const auditRes = await app.inject({ method: 'GET', url: '/api/v1/audit', headers: adminHeaders });
      expect(auditRes.statusCode).toBe(200);
      expect(auditRes.json().length).toBeGreaterThanOrEqual(2);

      const screensRes = await app.inject({ method: 'GET', url: '/api/v1/screens', headers: adminHeaders });
      expect(screensRes.statusCode).toBe(200);
      expect(screensRes.json().some((s: any) => s.id === DENIED_SCREEN_ID)).toBe(true);

      const resetCmdRes = await app.inject({
        method: 'POST',
        url: `/api/v1/screens/${DENIED_SCREEN_ID}/commands`,
        headers: adminHeaders,
        payload: { cmd: 'cmd.reset' }
      });
      expect(resetCmdRes.statusCode).toBe(200);

      const delMediaRes = await app.inject({
        method: 'DELETE',
        url: `/api/v1/media/${otherMediaId}`,
        headers: adminHeaders
      });
      expect(delMediaRes.statusCode).toBe(200);
    });
  });
});

/**
 * SEC-T02 — Perlindungan Path Traversal & safeJoin (SF-02, SV-12)
 * Referensi: docs/SECURITY.md §3.3 & §5, docs/IMPLEMENTATION_PLAN.md SK0-2.
 */
describe('SEC-T02: Path Traversal Protection & safeJoin (SF-02 / SV-12)', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let baseUrl: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'signage-sec-t02-'));
    // Create sensitive decoy files inside tempDir and verify server data dir too
    writeFileSync(join(tempDir, 'signing-key.json'), JSON.stringify({ secret: 'TOP-SECRET-SIGNING-KEY' }));

    const config = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      STORAGE_DIR: tempDir,
      COOKIE_SECRET: 'sec-t02-test-secret-at-least-32-chars-long'
    });
    app = buildApp(config);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind ephemeral port for SEC-T02');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    (app as any).realtimeService.close();
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects traversal payloads via app.inject (/assets/..%2f, %2e%2e%2f, NUL byte, /etc/passwd)', async () => {
    const payloads = [
      '/assets/..%2f..%2f..%2f..%2fdata%2fsigning-key.json',
      '/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2f%2e%2e%2fdata%2fsigning-key.json',
      '/assets/..%2f..%2f..%2f..%2fdata%2fdb.json',
      '/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2fpackage.json',
      '/assets/..%2f..%2f..%2f..%2f..%2f..%2f..%2fetc%2fpasswd',
      '/assets/..%5c..%5cpackage.json',
      '/assets/index.js%00.png',
      '/assets/..%2findex.html'
    ];

    for (const url of payloads) {
      const res = await app.inject({ method: 'GET', url });
      expect([403, 404]).toContain(res.statusCode);
      expect(res.body).not.toContain('PRIVATE KEY');
      expect(res.body).not.toContain('password_hash');
      expect(res.body).not.toContain('root:x:0');
      expect(res.body).not.toContain('"name": "signage-server-monorepo"');
      expect(res.body).not.toContain('CMS Digital Signage');
    }
  });

  it('rejects real HTTP traversal via curl --path-as-is (including %2e%2e%2f and raw ../)', async () => {
    const rawPaths = [
      '/assets/../../../../data/signing-key.json',
      '/assets/../../../../data/db.json',
      '/assets/../../../../package.json',
      '/assets/..%2f..%2f..%2f..%2fdata%2fsigning-key.json',
      '/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2f%2e%2e%2fpackage.json',
      '/assets/../../../../../../../etc/passwd',
      '/assets/../index.html'
    ];

    for (const p of rawPaths) {
      const { stdout: out } = await execFileAsync(
        'curl',
        ['-sS', '--max-time', '5', '--path-as-is', '-w', '\n__HTTP_STATUS__:%{http_code}', `${baseUrl}${p}`],
        { encoding: 'utf-8' }
      );
      const markerIdx = out.lastIndexOf('\n__HTTP_STATUS__:');
      const body = out.slice(0, markerIdx);
      const status = parseInt(out.slice(markerIdx + '\n__HTTP_STATUS__:'.length).trim(), 10);

      expect([403, 404]).toContain(status);
      expect(body).not.toContain('PRIVATE KEY');
      expect(body).not.toContain('password_hash');
      expect(body).not.toContain('root:x:0');
      expect(body).not.toContain('"name": "signage-server-monorepo"');
      expect(body).not.toContain('CMS Digital Signage');
    }
  });

  it('enforces safeJoin module directly (rejects .., NUL, backslash, absolute, symlink escape; allows valid file)', async () => {
    const safeJoinMod = await import('../src/security/safe-join.js');
    const { safeJoin, safeJoinExistingFile } = safeJoinMod;

    const sandboxBase = mkdtempSync(join(tmpdir(), 'signage-safejoin-base-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'signage-safejoin-outside-'));
    try {
      mkdirSync(join(sandboxBase, 'sub'), { recursive: true });
      writeFileSync(join(sandboxBase, 'sub', 'ok.js'), 'console.log("ok");');
      writeFileSync(join(outsideDir, 'secret.txt'), 'OUTSIDE-SECRET');
      symlinkSync(join(outsideDir, 'secret.txt'), join(sandboxBase, 'evil-link.js'));

      // Valid relative path
      expect(safeJoin(sandboxBase, 'sub/ok.js')).toBe(resolve(sandboxBase, 'sub/ok.js'));
      expect(safeJoinExistingFile(sandboxBase, 'sub/ok.js')).toBe(resolve(sandboxBase, 'sub/ok.js'));

      // Invalid / traversal paths MUST throw
      const badInputs = [
        '../outside.txt',
        'sub/../../outside.txt',
        '..%2fsecret.txt',
        '%2e%2e%2fsecret.txt',
        'sub\\..\\..\\secret.txt',
        'ok.js\0.png',
        'ok.js%00.png',
        '/etc/passwd',
        ''
      ];
      for (const bad of badInputs) {
        expect(() => safeJoin(sandboxBase, bad)).toThrow();
      }

      // Symlink pointing outside base MUST be rejected
      expect(() => safeJoinExistingFile(sandboxBase, 'evil-link.js')).toThrow();
    } finally {
      rmSync(sandboxBase, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('still serves legitimate compiled CMS assets under /assets/* with nosniff header', async () => {
    const cmsAssetsDir = resolve(process.cwd(), 'apps/cms/dist/assets');
    const files = readdirSync(cmsAssetsDir).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);

    const res = await app.inject({ method: 'GET', url: `/assets/${files[0]}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

/**
 * SEC-T03 — Unggahan Aman (SF-03, SF-11, SV-10, SV-11)
 * Referensi: docs/SECURITY.md §3.4 & §5, docs/IMPLEMENTATION_PLAN.md SK0-3.
 */
describe('SEC-T03: Secure Media Upload (Magic Bytes, Streaming .part, Sanitization, EICAR) (SF-03 / SV-10)', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let adminCookie: string;
  let adminCsrf: string;

  // Minimal valid magic-byte payloads
  const VALID_PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01
  ]);
  const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const VALID_MP4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // size + 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, // 'isom'
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32
  ]);
  const VALID_WEBP = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00\x00\x00\x00\x00', 'binary');
  const VALID_GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
  const EICAR_STRING = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

  function buildMultipart(filename: string, contentType: string, content: Buffer) {
    const boundary = '----SignageSecT03Boundary7MA4YWxkTrZu0gW';
    const header = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
      'utf-8'
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8');
    return {
      payload: Buffer.concat([header, content, footer]),
      contentType: `multipart/form-data; boundary=${boundary}`
    };
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'signage-sec-t03-'));
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: tempDir,
      COOKIE_SECRET: 'sec-t03-test-secret-at-least-32-chars-long'
    });
    app = buildApp(config);
    await app.ready();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    adminCookie = `__Host-session=${loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value}`;
    adminCsrf = loginRes.json().csrf_token;
  });

  afterAll(async () => {
    (app as any).realtimeService.close();
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects HTML, SVG, JS, and spoofed-MIME uploads with 415 and writes zero files', async () => {
    const badUploads = [
      { name: 'x.html', mime: 'text/html', buf: Buffer.from('<html><script>alert(1)</script></html>') },
      { name: 'x.svg', mime: 'image/svg+xml', buf: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>') },
      { name: 'spoof.png', mime: 'image/png', buf: Buffer.from('<svg onload="alert(1)"></svg>') },
      { name: 'spoof.mp4', mime: 'video/mp4', buf: Buffer.from('<!DOCTYPE html><body>xss</body>') },
      { name: 'payload.js', mime: 'image/jpeg', buf: Buffer.from('console.log("pwned");') }
    ];

    const mediaDir = join(tempDir, 'media');
    for (const item of badUploads) {
      const mp = buildMultipart(item.name, item.mime, item.buf);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/media/upload',
        headers: {
          cookie: adminCookie,
          'x-csrf-token': adminCsrf,
          'content-type': mp.contentType
        },
        payload: mp.payload
      });
      expect(res.statusCode).toBe(415);
    }

    const remainingFiles = readdirSync(mediaDir).filter((f) => !f.startsWith('.'));
    expect(remainingFiles).toHaveLength(0);
  });

  it('prevents traversal filename x.a/../../b from escaping media/ and derives extension strictly from magic bytes', async () => {
    // 1. Valid PNG bytes disguised with traversal filename & fake .exe/.. extension
    const mpValid = buildMultipart('x.a/../../b', 'application/octet-stream', VALID_PNG);
    const resValid = await app.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: {
        cookie: adminCookie,
        'x-csrf-token': adminCsrf,
        'content-type': mpValid.contentType
      },
      payload: mpValid.payload
    });

    expect(resValid.statusCode).toBe(200);
    const media = resValid.json();
    expect(media.mime).toBe('image/png');
    expect(media.type).toBe('image');
    expect(media.path).toMatch(/\.png$/);
    expect(media.path.startsWith(resolve(tempDir, 'media'))).toBe(true);
    // Original name metadata MUST be sanitized (no .. or /)
    expect(media.name).not.toContain('..');
    expect(media.name).not.toContain('/');
    expect(media.name.length).toBeLessThanOrEqual(120);

    // Confirm NOTHING was written outside media/ (e.g. tempDir/b or parent/b)
    const rootEntries = readdirSync(tempDir);
    expect(rootEntries).not.toContain('b');

    // 2. Valid MP4 bytes with malicious .exe extension -> stored as .mp4
    const mpVideo = buildMultipart('promo.exe', 'application/x-msdownload', VALID_MP4);
    const resVideo = await app.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: {
        cookie: adminCookie,
        'x-csrf-token': adminCsrf,
        'content-type': mpVideo.contentType
      },
      payload: mpVideo.payload
    });
    expect(resVideo.statusCode).toBe(200);
    const vid = resVideo.json();
    expect(vid.mime).toBe('video/mp4');
    expect(vid.type).toBe('video');
    expect(vid.path).toMatch(/\.mp4$/);
  });

  it('rejects EICAR antivirus test files (both standalone and PNG+EICAR polyglot) without persisting to media/', async () => {
    const mediaDir = join(tempDir, 'media');
    const beforeFiles = new Set(readdirSync(mediaDir).filter((f) => !f.startsWith('.')));

    // 1. Standalone EICAR
    const mpEicar = buildMultipart('eicar.com', 'application/octet-stream', Buffer.from(EICAR_STRING));
    const resEicar = await app.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf, 'content-type': mpEicar.contentType },
      payload: mpEicar.payload
    });
    expect([415, 422]).toContain(resEicar.statusCode);

    // 2. Polyglot: valid PNG header followed by EICAR signature
    const polyglot = Buffer.concat([VALID_PNG, Buffer.from(EICAR_STRING)]);
    const mpPoly = buildMultipart('innocent.png', 'image/png', polyglot);
    const resPoly = await app.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf, 'content-type': mpPoly.contentType },
      payload: mpPoly.payload
    });
    expect(resPoly.statusCode).toBe(422);

    const afterFiles = readdirSync(mediaDir).filter((f) => !f.startsWith('.'));
    expect(afterFiles.length).toBe(beforeFiles.size);
  });

  it('accepts valid JPEG, WebP, and GIF and truncates/sanitizes long original filenames to <= 120 chars', async () => {
    const longName = `${'A'.repeat(200)}<script>.jpg`;
    const cases = [
      { name: longName, buf: VALID_JPEG, expectedMime: 'image/jpeg', expectedExt: '.jpg' },
      { name: 'banner.webp', buf: VALID_WEBP, expectedMime: 'image/webp', expectedExt: '.webp' },
      { name: 'anim.gif', buf: VALID_GIF, expectedMime: 'image/gif', expectedExt: '.gif' }
    ];

    for (const c of cases) {
      const mp = buildMultipart(c.name, 'application/octet-stream', c.buf);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/media/upload',
        headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf, 'content-type': mp.contentType },
        payload: mp.payload
      });
      expect(res.statusCode).toBe(200);
      const json = res.json();
      expect(json.mime).toBe(c.expectedMime);
      expect(json.path.endsWith(c.expectedExt)).toBe(true);
      expect(json.name.length).toBeLessThanOrEqual(120);
      expect(json.name).not.toContain('<');
      expect(json.name).not.toContain('>');
    }
  });

  it('enforces per-type upload size limits and cleans up temporary .part files on rejection', async () => {
    const { Readable } = await import('node:stream');
    const mediaService = (app as any).mediaService;
    // Simulate a PNG stream exceeding a small test image limit (100 bytes)
    const oversizedPng = Buffer.concat([VALID_PNG, Buffer.alloc(200, 0x01)]);
    const stream = Readable.from([oversizedPng]);

    await expect(
      mediaService.saveUploadedStream('big.png', stream, 'usr-admin-01', { maxImageBytes: 100 })
    ).rejects.toMatchObject({ statusCode: 413 });

    const partsDir = join(tempDir, 'media', '.parts');
    if (readdirSync(tempDir).includes('media')) {
      const mediaChildren = readdirSync(join(tempDir, 'media'));
      if (mediaChildren.includes('.parts')) {
        expect(readdirSync(partsDir)).toHaveLength(0);
      }
    }
  });
});

describe('SEC-T04..T08: Register Removal, CORS Off, trustProxy, CSRF & __Host-session (SF-04..07 / SV-03,04,06,07,08)', () => {
  let app: FastifyInstance;
  let tempDir: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'signage-sec-t04-t08-'));
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: tempDir,
      COOKIE_SECRET: 'sec-t04-t08-test-secret-32-chars-minimum'
    });
    app = buildApp(config);
    await app.ready();
  });

  afterAll(async () => {
    (app as any).realtimeService.close();
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('SEC-T04: CSRF Protection, Origin/Sec-Fetch-Site Validation & __Host-session Cookie (SF-05 / SV-06)', () => {
    it('sets __Host-session cookie with Secure; HttpOnly; SameSite=Strict; Path=/ and no Domain', async () => {
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'admin', password: 'Admin123456!' }
      });
      expect(loginRes.statusCode).toBe(200);
      const setCookieRaw = loginRes.headers['set-cookie'];
      const setCookieList = Array.isArray(setCookieRaw) ? setCookieRaw : setCookieRaw ? [String(setCookieRaw)] : [];
      const hostCookieHeader = setCookieList.find((c) => c.startsWith('__Host-session='));
      expect(hostCookieHeader).toBeDefined();
      expect(hostCookieHeader).toContain('HttpOnly');
      expect(hostCookieHeader).toContain('Secure');
      expect(hostCookieHeader).toContain('SameSite=Strict');
      expect(hostCookieHeader).toContain('Path=/');
      expect(hostCookieHeader).not.toMatch(/Domain=/i);
      expect(setCookieList.some((c) => c.startsWith('session_id='))).toBe(false);
    });

    it('rejects cross-origin, missing-token, wrong-token, and cross-site POST/PUT/DELETE with 403, while allowing valid CMS E2E flow', async () => {
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin'
        },
        payload: { username: 'admin', password: 'Admin123456!' }
      });
      expect(loginRes.statusCode).toBe(200);
      const hostCookie = loginRes.cookies.find((c: any) => c.name === '__Host-session');
      expect(hostCookie).toBeDefined();
      const cookieHeader = `__Host-session=${hostCookie!.value}`;
      const csrfToken = loginRes.json().csrf_token;
      expect(typeof csrfToken).toBe('string');
      expect(csrfToken.length).toBeGreaterThanOrEqual(32);

      // 1. Safe GET works with __Host-session and returns csrf_token from /auth/me
      const meRes = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { cookie: cookieHeader, host: 'signage.local' }
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json().csrf_token).toBe(csrfToken);

      // 2. POST without X-CSRF-Token -> 403
      const noTokenRes = await app.inject({
        method: 'POST',
        url: '/api/v1/groups',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin'
        },
        payload: { id: 'grp-csrf-fail-1', name: 'Should Fail' }
      });
      expect(noTokenRes.statusCode).toBe(403);

      // 3. POST with wrong X-CSRF-Token -> 403
      const wrongTokenRes = await app.inject({
        method: 'POST',
        url: '/api/v1/groups',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': '0'.repeat(csrfToken.length)
        },
        payload: { id: 'grp-csrf-fail-2', name: 'Should Fail' }
      });
      expect(wrongTokenRes.statusCode).toBe(403);

      // 4. POST with valid token but foreign Origin -> 403
      const foreignOriginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/groups',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://evil.example',
          'x-csrf-token': csrfToken
        },
        payload: { id: 'grp-csrf-fail-3', name: 'Should Fail' }
      });
      expect(foreignOriginRes.statusCode).toBe(403);

      // 5. POST with valid token but Origin: null -> 403
      const nullOriginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/groups',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'null',
          'x-csrf-token': csrfToken
        },
        payload: { id: 'grp-csrf-fail-4', name: 'Should Fail' }
      });
      expect(nullOriginRes.statusCode).toBe(403);

      // 6. POST with valid token & matching Origin but Sec-Fetch-Site: cross-site -> 403
      const crossSiteRes = await app.inject({
        method: 'POST',
        url: '/api/v1/groups',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'cross-site',
          'x-csrf-token': csrfToken
        },
        payload: { id: 'grp-csrf-fail-5', name: 'Should Fail' }
      });
      expect(crossSiteRes.statusCode).toBe(403);

      // 7. Valid CMS E2E flow: POST -> PUT -> DELETE -> logout with valid __Host-session + X-CSRF-Token + same-origin
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/groups',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken
        },
        payload: { id: 'grp-cms-e2e', name: 'CMS E2E Group' }
      });
      expect(createRes.statusCode).toBe(200);

      // PUT without CSRF fails with 403
      const putFailRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/groups/grp-cms-e2e',
        headers: { cookie: cookieHeader, host: 'signage.local', origin: 'https://signage.local' },
        payload: { name: 'Unauthorized Update' }
      });
      expect(putFailRes.statusCode).toBe(403);

      // PUT with CSRF succeeds
      const putOkRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/groups/grp-cms-e2e',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken
        },
        payload: { name: 'CMS E2E Group Updated' }
      });
      expect(putOkRes.statusCode).toBe(200);

      // DELETE without CSRF fails with 403
      const delFailRes = await app.inject({
        method: 'DELETE',
        url: '/api/v1/groups/grp-cms-e2e',
        headers: { cookie: cookieHeader, host: 'signage.local', origin: 'https://signage.local' }
      });
      expect(delFailRes.statusCode).toBe(403);

      // DELETE with CSRF succeeds
      const delOkRes = await app.inject({
        method: 'DELETE',
        url: '/api/v1/groups/grp-cms-e2e',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken
        }
      });
      expect(delOkRes.statusCode).toBe(200);

      // Logout with CSRF succeeds
      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: {
          cookie: cookieHeader,
          host: 'signage.local',
          origin: 'https://signage.local',
          'sec-fetch-site': 'same-origin',
          'x-csrf-token': csrfToken
        }
      });
      expect(logoutRes.statusCode).toBe(200);
    });
  });

  describe('SEC-T05: CORS Disabled for Foreign Origins (SF-06 / SV-07)', () => {
    it('never returns Access-Control-Allow-Origin or credentials for foreign origins', async () => {
      const foreignOrigin = 'https://evil-attacker.example';

      const getHealth = await app.inject({
        method: 'GET',
        url: '/healthz',
        headers: { origin: foreignOrigin }
      });
      expect(getHealth.headers['access-control-allow-origin']).toBeUndefined();
      expect(getHealth.headers['access-control-allow-credentials']).toBeUndefined();

      const getCaptcha = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/captcha',
        headers: { origin: foreignOrigin }
      });
      expect(getCaptcha.headers['access-control-allow-origin']).toBeUndefined();
      expect(getCaptcha.headers['access-control-allow-credentials']).toBeUndefined();

      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/screens',
        headers: {
          origin: foreignOrigin,
          'access-control-request-method': 'POST'
        }
      });
      expect(preflight.headers['access-control-allow-origin']).toBeUndefined();
      expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();
    });
  });

  describe('SEC-T06: Login Brute-Force Throttling & Uniform Response (SV-04)', () => {
    it('throttles/locks out after repeated failed logins (50 attempts) with uniform error responses', async () => {
      const tempDirBf = mkdtempSync(join(tmpdir(), 'signage-sec-t06-'));
      const bfApp = buildApp(
        loadConfig({
          PORT: '0',
          NODE_ENV: 'test',
          STORAGE_DIR: tempDirBf,
          COOKIE_SECRET: 'sec-t06-test-secret-32-chars-minimum-ok'
        })
      );
      await bfApp.ready();

      try {
        // Uniform error response between existing account vs non-existent account
        const resExistingUser = await bfApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          remoteAddress: '10.0.10.1',
          payload: { username: 'admin', password: 'WrongPassword1!' }
        });
        const resUnknownUser = await bfApp.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          remoteAddress: '10.0.10.2',
          payload: { username: 'totally_nonexistent_user_999', password: 'WrongPassword1!' }
        });
        expect(resExistingUser.statusCode).toBe(401);
        expect(resUnknownUser.statusCode).toBe(401);
        expect(resExistingUser.json()).toEqual(resUnknownUser.json());

        // 50 brute-force attempts against admin from one IP -> must trigger 429 lockout with Retry-After
        let count401 = 0;
        let count429 = 0;
        let hasRetryAfter = false;

        for (let i = 0; i < 50; i++) {
          const res = await bfApp.inject({
            method: 'POST',
            url: '/api/v1/auth/login',
            remoteAddress: '10.0.10.50',
            payload: { username: 'admin', password: `WrongPass_${i}!` }
          });
          if (res.statusCode === 401) count401++;
          if (res.statusCode === 429) {
            count429++;
            if (res.headers['retry-after']) hasRetryAfter = true;
          }
        }

        expect(count401).toBeLessThanOrEqual(5);
        expect(count429).toBeGreaterThanOrEqual(45);
        expect(hasRetryAfter).toBe(true);
      } finally {
        (bfApp as any).realtimeService.close();
        await bfApp.close();
        rmSync(tempDirBf, { recursive: true, force: true });
      }
    });
  });

  describe('SEC-T07: Self-Registration Endpoint Removed (SF-04 / SV-03)', () => {
    it('returns 404/405 for POST /api/v1/auth/register and POST /auth/register and creates no user', async () => {
      const resApi = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          username: 'rogue_self_reg',
          password: 'RoguePassword123!'
        }
      });
      expect([404, 405]).toContain(resApi.statusCode);

      const resShort = await app.inject({
        method: 'POST',
        url: '/auth/register',
        headers: { accept: 'text/html' },
        payload: {
          username: 'rogue_self_reg_2',
          password: 'RoguePassword123!'
        }
      });
      expect([404, 405]).toContain(resShort.statusCode);

      const db = (app as any).db;
      expect(db.getUserByUsername('rogue_self_reg')).toBeUndefined();
      expect(db.getUserByUsername('rogue_self_reg_2')).toBeUndefined();
    });
  });

  describe('SEC-T08: trustProxy Allowlist, X-Forwarded-For Anti-Spoofing & Default Loopback Binding (SF-07 / SV-08)', () => {
    it('defaults HOST to 127.0.0.1 and ignores spoofed X-Forwarded-For when connecting directly', async () => {
      const defaultConfig = loadConfig({
        NODE_ENV: 'test',
        STORAGE_DIR: tempDir
      });
      expect(defaultConfig.HOST).toBe('127.0.0.1');

      // Direct request to app with default TRUST_PROXY (disabled) -> X-Forwarded-For MUST be ignored
      let seenIp = '';
      const dir1 = mkdtempSync(join(tmpdir(), 'signage-sec-t08-direct-'));
      const directApp = buildApp(
        loadConfig({
          PORT: '0',
          NODE_ENV: 'test',
          STORAGE_DIR: dir1,
          COOKIE_SECRET: 'sec-t08-test-secret-32-chars-minimum-ok'
        })
      );
      directApp.addHook('onRequest', async (req) => {
        seenIp = req.ip;
      });
      await directApp.ready();
      try {
        await directApp.inject({
          method: 'GET',
          url: '/healthz',
          remoteAddress: '192.168.50.25',
          headers: { 'x-forwarded-for': '203.0.113.99' }
        });
        expect(seenIp).toBe('192.168.50.25');
      } finally {
        (directApp as any).realtimeService.close();
        await directApp.close();
        rmSync(dir1, { recursive: true, force: true });
      }
    });

    it('rejects wildcard TRUST_PROXY=true/* and honors X-Forwarded-For ONLY from explicit allowlisted proxy IPs', async () => {
      // 1. Even if TRUST_PROXY=true is mistakenly set, wildcard trust must NOT be enabled
      let seenWildcardIp = '';
      const dirWild = mkdtempSync(join(tmpdir(), 'signage-sec-t08-wild-'));
      const wildApp = buildApp(
        loadConfig({
          PORT: '0',
          NODE_ENV: 'test',
          STORAGE_DIR: dirWild,
          TRUST_PROXY: 'true',
          COOKIE_SECRET: 'sec-t08-wild-secret-32-chars-minimum-ok'
        })
      );
      wildApp.addHook('onRequest', async (req) => {
        seenWildcardIp = req.ip;
      });
      await wildApp.ready();
      try {
        await wildApp.inject({
          method: 'GET',
          url: '/healthz',
          remoteAddress: '192.168.50.30',
          headers: { 'x-forwarded-for': '198.51.100.42' }
        });
        expect(seenWildcardIp).toBe('192.168.50.30');
      } finally {
        (wildApp as any).realtimeService.close();
        await wildApp.close();
        rmSync(dirWild, { recursive: true, force: true });
      }

      // 2. Explicit proxy allowlist: untrusted peer ignored, trusted proxy honored
      let seenProxyIp = '';
      const dirAllow = mkdtempSync(join(tmpdir(), 'signage-sec-t08-allow-'));
      const allowApp = buildApp(
        loadConfig({
          PORT: '0',
          NODE_ENV: 'test',
          STORAGE_DIR: dirAllow,
          TRUST_PROXY: '172.20.0.10',
          COOKIE_SECRET: 'sec-t08-allow-secret-32-chars-minimum-ok'
        })
      );
      allowApp.addHook('onRequest', async (req) => {
        seenProxyIp = req.ip;
      });
      await allowApp.ready();
      try {
        // Untrusted peer spoofing X-Forwarded-For -> ignored
        await allowApp.inject({
          method: 'GET',
          url: '/healthz',
          remoteAddress: '192.168.1.77',
          headers: { 'x-forwarded-for': '203.0.113.10' }
        });
        expect(seenProxyIp).toBe('192.168.1.77');

        // Trusted Caddy proxy IP -> honored
        await allowApp.inject({
          method: 'GET',
          url: '/healthz',
          remoteAddress: '172.20.0.10',
          headers: { 'x-forwarded-for': '198.51.100.88' }
        });
        expect(seenProxyIp).toBe('198.51.100.88');
      } finally {
        (allowApp as any).realtimeService.close();
        await allowApp.close();
        rmSync(dirAllow, { recursive: true, force: true });
      }
    });
  });
});

/**
 * SEC-T10 & SEC-T11 — Rahasia Produksi, *_FILE, Izin Berkas data/ 0700/0600, dan Token Hash (SF-08 / SV-14 / SV-15)
 * Referensi: docs/SECURITY.md §3.5 & §5, docs/IMPLEMENTATION_PLAN.md SK0-5.
 */
describe('SEC-T10 & SEC-T11: Production Secrets Guard, *_FILE Loader, 0700/0600 Permissions & Hashed Device Tokens (SF-08 / SV-14 / SV-15)', () => {
  const VALID_PROD_COOKIE_SECRET = '9f4a8c2d7e1b6039a5f2d8c4e7b1093a6f2e8c4d1b7a9035c2e6f8a1d4b7c092';
  const VALID_PROD_ADMIN_PASS = 'Str0ng!Signage#ProdPass2026';
  const VALID_PROD_CA_FP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff';

  describe('SEC-T10: Production Refuses to Start with Default/Weak Secrets & Supports *_FILE (SV-14)', () => {
    it('refuses production boot when default secrets, short cookie secret, weak admin password, or placeholder CA fingerprint are used', () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'signage-sec-t10-'));
      try {
        // 1. All defaults in production -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: tempDir
          })
        ).toThrow();

        // 2. Default COOKIE_SECRET -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: tempDir,
            COOKIE_SECRET: 'digital-signage-super-secure-cookie-secret-32-chars-min',
            ADMIN_INITIAL_PASSWORD: VALID_PROD_ADMIN_PASS,
            ROOT_CA_FINGERPRINT: VALID_PROD_CA_FP
          })
        ).toThrow(/COOKIE_SECRET/);

        // 3. Short COOKIE_SECRET (< 32 bytes) -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: tempDir,
            COOKIE_SECRET: 'short-secret-123',
            ADMIN_INITIAL_PASSWORD: VALID_PROD_ADMIN_PASS,
            ROOT_CA_FINGERPRINT: VALID_PROD_CA_FP
          })
        ).toThrow(/COOKIE_SECRET/);

        // 4. Default ADMIN_INITIAL_PASSWORD (Admin123456!) -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: tempDir,
            COOKIE_SECRET: VALID_PROD_COOKIE_SECRET,
            ADMIN_INITIAL_PASSWORD: 'Admin123456!',
            ROOT_CA_FINGERPRINT: VALID_PROD_CA_FP
          })
        ).toThrow(/ADMIN_INITIAL_PASSWORD/);

        // 5. Short ADMIN_INITIAL_PASSWORD (< 12 chars) -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: tempDir,
            COOKIE_SECRET: VALID_PROD_COOKIE_SECRET,
            ADMIN_INITIAL_PASSWORD: 'Short123!',
            ROOT_CA_FINGERPRINT: VALID_PROD_CA_FP
          })
        ).toThrow(/ADMIN_INITIAL_PASSWORD/);

        // 6. Placeholder ROOT_CA_FINGERPRINT (SHA-256 of empty string) -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: tempDir,
            COOKIE_SECRET: VALID_PROD_COOKIE_SECRET,
            ADMIN_INITIAL_PASSWORD: VALID_PROD_ADMIN_PASS,
            ROOT_CA_FINGERPRINT: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
          })
        ).toThrow(/ROOT_CA_FINGERPRINT/);

        // 7. Valid strong secrets in production -> MUST succeed
        const validProdCfg = loadConfig({
          NODE_ENV: 'production',
          STORAGE_DIR: tempDir,
          COOKIE_SECRET: VALID_PROD_COOKIE_SECRET,
          ADMIN_INITIAL_PASSWORD: VALID_PROD_ADMIN_PASS,
          ROOT_CA_FINGERPRINT: VALID_PROD_CA_FP
        });
        expect(validProdCfg.NODE_ENV).toBe('production');
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('loads secrets from *_FILE paths (Docker/systemd secrets) and rejects unreadable *_FILE', () => {
      const secretDir = mkdtempSync(join(tmpdir(), 'signage-sec-t10-files-'));
      try {
        const cookieFile = join(secretDir, 'cookie_secret');
        const adminPassFile = join(secretDir, 'admin_password');
        const caFpFile = join(secretDir, 'ca_fingerprint');

        writeFileSync(cookieFile, `${VALID_PROD_COOKIE_SECRET}\n`, { mode: 0o400 });
        writeFileSync(adminPassFile, `${VALID_PROD_ADMIN_PASS}\n`, { mode: 0o400 });
        writeFileSync(caFpFile, `${VALID_PROD_CA_FP}\n`, { mode: 0o400 });

        const cfg = loadConfig({
          NODE_ENV: 'production',
          STORAGE_DIR: join(secretDir, 'data'),
          COOKIE_SECRET_FILE: cookieFile,
          ADMIN_INITIAL_PASSWORD_FILE: adminPassFile,
          ROOT_CA_FINGERPRINT_FILE: caFpFile
        });

        expect(cfg.COOKIE_SECRET).toBe(VALID_PROD_COOKIE_SECRET);
        expect(cfg.ADMIN_INITIAL_PASSWORD).toBe(VALID_PROD_ADMIN_PASS);
        expect(cfg.ROOT_CA_FINGERPRINT).toBe(VALID_PROD_CA_FP);

        // Missing *_FILE path -> MUST throw
        expect(() =>
          loadConfig({
            NODE_ENV: 'production',
            STORAGE_DIR: join(secretDir, 'data'),
            COOKIE_SECRET_FILE: join(secretDir, 'does-not-exist'),
            ADMIN_INITIAL_PASSWORD_FILE: adminPassFile,
            ROOT_CA_FINGERPRINT_FILE: caFpFile
          })
        ).toThrow(/COOKIE_SECRET_FILE/);
      } finally {
        chmodSync(join(secretDir, 'cookie_secret'), 0o600);
        chmodSync(join(secretDir, 'admin_password'), 0o600);
        chmodSync(join(secretDir, 'ca_fingerprint'), 0o600);
        rmSync(secretDir, { recursive: true, force: true });
      }
    });
  });

  describe('SEC-T11: Filesystem Permissions 0700/0600 & No Plaintext Device Token in db.json (SV-15 / SC-15)', () => {
    it('enforces 0700 on data/ and 0600 on db.json & signing-key.json and stores ONLY hashed device tokens on disk', async () => {
      const parentDir = mkdtempSync(join(tmpdir(), 'signage-sec-t11-'));
      const dataDir = join(parentDir, 'data');

      const config = loadConfig({
        PORT: '0',
        NODE_ENV: 'production',
        STORAGE_DIR: dataDir,
        COOKIE_SECRET: VALID_PROD_COOKIE_SECRET,
        ADMIN_INITIAL_PASSWORD: VALID_PROD_ADMIN_PASS,
        ROOT_CA_FINGERPRINT: VALID_PROD_CA_FP
      });

      const app = buildApp(config);
      await app.ready();

      try {
        // 1. Check directory and file permissions
        const dataStat = statSync(dataDir);
        expect(dataStat.mode & 0o777).toBe(0o700);

        const dbFilePath = join(dataDir, 'db.json');
        const dbStat = statSync(dbFilePath);
        expect(dbStat.mode & 0o777).toBe(0o600);

        // KeyService should persist signing-key.json with 0600 (verify directly via KeyService with dataDir)
        const { KeyService } = await import('../src/keys/service.js');
        new KeyService(dataDir);
        const keyFilePath = join(dataDir, 'signing-key.json');
        const keyStat = statSync(keyFilePath);
        expect(keyStat.mode & 0o777).toBe(0o600);

        // 2. Register & pair a device and verify NO plaintext device token is written to db.json
        const deviceKeys = generateKeyPairSync('ec', {
          namedCurve: 'P-256',
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        });
        const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

        const regRes = await app.inject({
          method: 'POST',
          url: '/api/v1/player/register',
          payload: {
            node_name: 'SecT11-Display',
            pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 'abcd', hash: 'ef01' },
            public_key: deviceJwk,
            platform: 'linux-x86_64',
            mode: 'desktop',
            version: '1.0.0',
            capabilities: {
              codecs: ['h264'],
              max_resolution: [1920, 1080],
              audio_out: 'hdmi',
              hls: true,
              webrtc: false,
              service_worker: false,
              wake_lock: true,
              mediacaps: {}
            }
          }
        });
        expect(regRes.statusCode).toBe(201);
        const { device_id, pairing_code, poll_token } = regRes.json();

        // Login as admin (with captcha in production mode)
        const captcha = (app as any).captchaService.generate();
        const captchaRecord = (app as any).captchaService.store.get(captcha.id);
        const loginRes = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: {
            username: 'admin',
            password: VALID_PROD_ADMIN_PASS,
            captcha_id: captcha.id,
            captcha_answer: captchaRecord.text
          }
        });
        expect(loginRes.statusCode).toBe(200);
        const adminCookie = `__Host-session=${loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value}`;
        const adminCsrf = loginRes.json().csrf_token;

        const pairRes = await app.inject({
          method: 'POST',
          url: '/api/v1/screens/screen-lobby-01/pair',
          headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
          payload: { code: pairing_code }
        });
        expect(pairRes.statusCode).toBe(200);

        // Node polls and receives the plaintext device_token once
        const pollRes = await app.inject({
          method: 'GET',
          url: `/api/v1/player/pairing/${device_id}`,
          headers: { authorization: `Poll ${poll_token}` }
        });
        expect(pollRes.statusCode).toBe(200);
        const deviceToken = pollRes.json().device_token as string;
        expect(deviceToken).toMatch(/^dev_tok_/);

        // S0-2: flush debounced writes before inspecting db.json on disk
        (app as any).db.flush();

        // Verify db.json on disk contains ZERO plaintext device token (no dev_tok_, no raw_token, no pairing.device_token)
        const rawDbContent = readFileSync(dbFilePath, 'utf-8');
        expect(rawDbContent).not.toContain(deviceToken);
        expect(rawDbContent).not.toContain('dev_tok_');
        expect(rawDbContent).not.toContain('"raw_token"');
        expect(rawDbContent).not.toContain('"device_token"');

        // Verify device record HAS token_hash (64 hex SHA-256)
        const parsedDb = JSON.parse(rawDbContent);
        const savedDevice = parsedDb.devices.find((d: any) => d.id === device_id);
        expect(savedDevice).toBeDefined();
        expect(savedDevice.token_hash).toMatch(/^[0-9a-f]{64}$/);

        // Verify device authentication STILL succeeds using the hashed token
        const ts = Math.floor(Date.now() / 1000);
        const nonce = 'sec-t11-nonce-001';
        const strToSign = formatRestStringToSign('GET', '/api/v1/player/check', ts, nonce, '');
        const sig = signP1363(deviceKeys.privateKey, strToSign);
        const checkRes = await app.inject({
          method: 'GET',
          url: '/api/v1/player/check',
          headers: {
            authorization: `Device ${deviceToken}`,
            'x-device-id': device_id,
            'x-ts': String(ts),
            'x-nonce': nonce,
            'x-sig': sig
          }
        });
        expect(checkRes.statusCode).toBe(200);
      } finally {
        (app as any).realtimeService.close();
        await app.close();
        rmSync(parentDir, { recursive: true, force: true });
      }
    });
  });
});

/**
 * SK0-6 & SEC-T09 — Matikan Umpan Update (/updates/* -> 204), Lindungi Ops (/metrics, /healthz minimal),
 * dan Header Keamanan SV-09 (SF-10 / SF-12 / SF-13 / SV-09 / SV-17 / SV-18)
 */
describe('SK0-6 & SEC-T09: Disabled Update Feed, Minimal /healthz, Protected /metrics & SV-09 Security Headers', () => {
  let app: FastifyInstance;
  let tempDir: string;
  let adminCookie: string;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'signage-sk0-6-'));
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: tempDir,
      COOKIE_SECRET: 'sk0-6-security-headers-test-secret-32chars'
    });
    app = buildApp(config);
    await app.ready();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    expect(loginRes.statusCode).toBe(200);
    adminCookie = `__Host-session=${loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value}`;
  });

  afterAll(async () => {
    (app as any).realtimeService.close();
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('disables update feed by returning 204 No Content on /updates/* (SF-10 / SV-18)', async () => {
    for (const url of [
      '/updates/linux-x86_64/latest',
      '/updates/windows-x86_64/latest',
      '/updates/binaries/signage-node-linux-x86_64.tar.gz'
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
    }
  });

  it('returns minimal /healthz ({status, timestamp, database} only) and protects /metrics (SF-12 / SV-17)', async () => {
    const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthRes.statusCode).toBe(200);
    const healthJson = healthRes.json();
    expect(Object.keys(healthJson).sort()).toEqual(['database', 'status', 'timestamp']);
    expect(healthJson.status).toBe('pass');
    expect(healthJson.database).toBe('connected');
    expect(typeof healthJson.timestamp).toBe('number');

    // /metrics without session -> 401
    const metricsAnon = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsAnon.statusCode).toBe(401);

    // /metrics with Admin session -> 200
    const metricsAdmin = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { cookie: adminCookie }
    });
    expect(metricsAdmin.statusCode).toBe(200);

    // Root fallback page MUST NOT link to /metrics (SF-13 / SV-17)
    const rootRes = await app.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.body).not.toContain('href="/metrics"');
  });

  it('SEC-T09: emits all SV-09 security headers on app responses and Caddyfile (no public /metrics proxy)', async () => {
    const endpoints = [
      { url: '/', isApi: false },
      { url: '/healthz', isApi: true },
      { url: '/api/v1/auth/captcha', isApi: true }
    ];

    for (const ep of endpoints) {
      const res = await app.inject({ method: 'GET', url: ep.url });
      expect(res.statusCode).toBe(200);

      const csp = String(res.headers['content-security-policy'] || '');
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("img-src 'self' data: blob:");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'self'");

      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(String(res.headers['permissions-policy'] || '')).toContain('camera=()');
      expect(String(res.headers['permissions-policy'] || '')).toContain('microphone=()');
      expect(String(res.headers['permissions-policy'] || '')).toContain('geolocation=()');
      expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(String(res.headers['strict-transport-security'] || '')).toContain('max-age=');

      if (ep.isApi) {
        expect(String(res.headers['cache-control'] || '')).toContain('no-store');
      }
    }

    // Verify deploy/Caddyfile does not publicly proxy /metrics and declares SV-09 headers
    const caddyPath = resolve(process.cwd(), 'deploy/Caddyfile');
    const caddyContent = readFileSync(caddyPath, 'utf-8');
    expect(caddyContent).not.toMatch(/@api\s+path[^\n]*\/metrics/);
    expect(caddyContent).toContain('Content-Security-Policy');
    expect(caddyContent).toContain('Referrer-Policy "no-referrer"');
    expect(caddyContent).toContain('Permissions-Policy');
    expect(caddyContent).toContain('Cross-Origin-Opener-Policy "same-origin"');
    expect(caddyContent).toContain('-Server');
  });
});
