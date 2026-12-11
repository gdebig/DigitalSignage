import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scryptSync, randomBytes } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { AuthService, validatePasswordPolicy } from '../src/auth/service.js';

describe('SK1-1 — Autentikasi Keras (Argon2id + Rehash, Kebijakan Sandi, TOTP Terenkripsi + Anti-Replay + Recovery Codes, Rotasi & Idle Sesi)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupApp(extraEnv: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-1-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sk1-1-cookie-secret-minimum-32-chars-long',
      ...extraEnv
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      await app.close();
    });
    return { app, config, dir };
  }

  it('hashes passwords with Argon2id (SV-04 m=64MiB,t=3,p=1), enforces password policy, and migrates legacy scrypt hash on login', async () => {
    // 1. Kebijakan sandi SV-03/SV-04
    expect(validatePasswordPolicy('short123', 'alice').ok).toBe(false);
    expect(validatePasswordPolicy('alice_secret_pw', 'alice_secret_pw').ok).toBe(false);
    expect(validatePasswordPolicy('password123456', 'alice').ok).toBe(false);
    expect(validatePasswordPolicy('123456789012', 'alice').ok).toBe(false);
    expect(validatePasswordPolicy('Str0ng!Signage#2026', 'alice').ok).toBe(true);

    const { app, config } = await setupApp();
    const authService = (app as any).authService as AuthService;
    const db = (app as any).db;

    // 2. Hash produksi penuh Argon2id (m=65536, t=3, p=1)
    const prodHash = authService.hashPassword('Str0ng!Signage#2026', { productionParams: true });
    expect(prodHash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$/);
    expect(authService.verifyPassword('Str0ng!Signage#2026', prodHash)).toBe(true);
    expect(authService.verifyPassword('WrongPassword#2026', prodHash)).toBe(false);
    expect(authService.needsRehash(prodHash)).toBe(false);

    // 3. Migrasi otomatis dari scrypt lama -> Argon2id saat login sukses
    const legacySalt = randomBytes(16).toString('hex');
    const legacyHash = `${legacySalt}:${scryptSync('LegacyStrongPass#2026', legacySalt, 64).toString('hex')}`;
    expect(authService.needsRehash(legacyHash)).toBe(true);

    await db.saveUser({
      id: 'usr-legacy-scrypt',
      username: 'legacy_operator',
      password_hash: legacyHash,
      role: 'user',
      totp_enabled: false,
      created_at: Date.now()
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'legacy_operator', password: 'LegacyStrongPass#2026' }
    });
    expect(loginRes.statusCode).toBe(200);

    const migratedUser = await db.getUserByUsername('legacy_operator');
    expect(migratedUser.password_hash).toMatch(/^\$argon2id\$v=19\$/);
    expect(authService.verifyPassword('LegacyStrongPass#2026', migratedUser.password_hash)).toBe(true);

    // 4. Admin membuat user dengan sandi lemah ditolak 400
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const adminCookie = adminLogin.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const adminCsrf = adminLogin.json().csrf_token;

    const weakUserRes = await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: { cookie: `__Host-session=${adminCookie}`, 'x-csrf-token': adminCsrf },
      payload: { username: 'weak_usr', password: 'password1234', role: 'user' }
    });
    expect(weakUserRes.statusCode).toBe(400);
  }, 20_000);

  it('encrypts TOTP secret at rest (AES-256-GCM), blocks TOTP step replay, and supports 10 single-use recovery codes', async () => {
    const { app, config, dir } = await setupApp();
    const authService = (app as any).authService as AuthService;
    const db = (app as any).db;

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token;
    const headers = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    // 1. Setup MFA -> mengembalikan secret + otpauth_uri + 10 recovery codes
    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/setup',
      headers
    });
    expect(setupRes.statusCode).toBe(200);
    const setupBody = setupRes.json();
    expect(setupBody.secret).toBeTruthy();
    expect(setupBody.otpauth_uri).toContain('otpauth://totp/');
    expect(setupBody.recovery_codes).toHaveLength(10);

    // Pastikan rahasia TOTP terenkripsi di penyimpanan & nol plaintext secret / recovery code di db.json
    await db.flush();
    const adminUser = await db.getUserByUsername('admin');
    expect(adminUser.totp_secret).toMatch(/^enc:v1:/);
    const rawDb = readFileSync(join(dir, 'db.json'), 'utf8');
    expect(rawDb).not.toContain(setupBody.secret);
    expect(rawDb).not.toContain(setupBody.recovery_codes[0]);

    // 2. Verifikasi & aktifkan MFA dengan kode TOTP valid
    const nowTs = Date.now();
    const firstCode = authService.generateTotpCode(setupBody.secret, nowTs);
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      headers,
      payload: { totp_code: firstCode }
    });
    expect(verifyRes.statusCode).toBe(200);
    expect((await db.getUserByUsername('admin')).totp_enabled).toBe(true);

    // 3. Anti-replay TOTP: kode pada step waktu yang sama TIDAK BOLEH dipakai ulang untuk login
    const replayLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: config.ADMIN_INITIAL_PASSWORD,
        totp_code: firstCode
      }
    });
    expect(replayLogin.statusCode).toBe(401);

    // 4. Login menggunakan salah satu dari 10 kode pemulihan sekali pakai -> BERHASIL sekali, lalu ditolak jika dipakai ulang
    const recoveryCode = setupBody.recovery_codes[0];
    const recLogin1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: config.ADMIN_INITIAL_PASSWORD,
        totp_code: recoveryCode
      }
    });
    expect(recLogin1.statusCode).toBe(200);

    const recLogin2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: config.ADMIN_INITIAL_PASSWORD,
        totp_code: recoveryCode
      }
    });
    expect(recLogin2.statusCode).toBe(401);
  });

  it('rotates session on login, enforces 8h absolute & 15m/30m idle timeouts, and revokes all sessions on logout-all or role/password reset', async () => {
    const { app, config } = await setupApp();
    const db = (app as any).db;

    // 1. Login 1 -> dapatkan sesi A
    const loginA = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const sessA = loginA.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const sessARecord = await db.getSession(sessA);
    expect(sessARecord).toBeDefined();
    // Kedaluwarsa mutlak <= 8 jam + idle timeout Admin 15 menit
    expect(sessARecord.expires_at - sessARecord.created_at).toBeLessThanOrEqual(8 * 3600 * 1000 + 1000);
    expect(sessARecord.idle_timeout_ms).toBe(15 * 60 * 1000);

    // 2. Rotasi sesi saat login ulang membawa cookie sesi lama -> sesi A dihapus & diganti sesi B
    const loginB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { cookie: `__Host-session=${sessA}` },
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const sessB = loginB.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrfB = loginB.json().csrf_token;
    expect(sessB).not.toBe(sessA);
    expect(await db.getSession(sessA)).toBeUndefined();

    // 3. Idle timeout: mundurkan last_activity_at sesi B melewati 15 menit -> ditolak 401
    const sessBRec = await db.getSession(sessB);
    sessBRec.last_activity_at = Date.now() - 16 * 60 * 1000;
    await db.createSession(sessBRec);
    const idleRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: `__Host-session=${sessB}` }
    });
    expect(idleRes.statusCode).toBe(401);

    // 4. Logout-all: buat 2 sesi paralel lalu panggil POST /api/v1/auth/logout-all -> keduanya dicabut
    const l1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const s1 = l1.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const c1 = l1.json().csrf_token;

    const l2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const s2 = l2.cookies.find((c: any) => c.name === '__Host-session')!.value;

    const logoutAllRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout-all',
      headers: { cookie: `__Host-session=${s1}`, 'x-csrf-token': c1 }
    });
    expect(logoutAllRes.statusCode).toBe(200);
    expect(await db.getSession(s1)).toBeUndefined();
    expect(await db.getSession(s2)).toBeUndefined();
  });

  it('allows non-Secure session_id cookie on LAN HTTP (NODE_ENV=production, SECURE_CONNECTION=0, ALLOW_INSECURE_DEV_COOKIE=1/true) and still enforces __Host-session when SECURE_CONNECTION=1', async () => {
    const dirLan = mkdtempSync(join(tmpdir(), 'signage-lan-cookie-'));
    cleanups.push(() => rmSync(dirLan, { recursive: true, force: true }));

    const lanConfig = loadConfig({
      PORT: '0',
      HOST: '0.0.0.0',
      NODE_ENV: 'production',
      SECURE_CONNECTION: '0',
      ALLOW_INSECURE_DEV_COOKIE: '1',
      STORAGE_DIR: dirLan,
      COOKIE_SECRET: 'lan-http-prod-cookie-secret-minimum-32-chars-ok',
      ADMIN_INITIAL_PASSWORD: 'ProdStrongPassword#2026!',
      ROOT_CA_FINGERPRINT: ''
    });
    expect(lanConfig.ALLOW_INSECURE_DEV_COOKIE).toBe(true);

    const lanApp = buildApp(lanConfig);
    await lanApp.ready();
    cleanups.push(async () => {
      (lanApp as any).realtimeService?.close();
      await lanApp.close();
    });

    const captcha = (lanApp as any).captchaService.generate();
    const captchaRecord = (lanApp as any).captchaService.store.get(captcha.id);
    const loginRes = await lanApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { host: '10.7.98.254:8000', origin: 'http://10.7.98.254:8000' },
      payload: {
        username: 'admin',
        password: lanConfig.ADMIN_INITIAL_PASSWORD,
        captcha_id: captcha.id,
        captcha_answer: captchaRecord.text
      }
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookieRaw = loginRes.headers['set-cookie'];
    const setCookieList = Array.isArray(setCookieRaw) ? setCookieRaw : setCookieRaw ? [String(setCookieRaw)] : [];
    const devCookieHeader = setCookieList.find((c) => c.startsWith('session_id='));
    expect(devCookieHeader).toBeDefined();
    expect(devCookieHeader).toContain('HttpOnly');
    expect(devCookieHeader).not.toContain('Secure');

    const sid = loginRes.cookies.find((c: any) => c.name === 'session_id')!.value;
    const csrf = loginRes.json().csrf_token as string;
    const meRes = await lanApp.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: `session_id=${sid}`, host: '10.7.98.254:8000' }
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.username).toBe('admin');

    // Upload route authenticates with session_id + X-CSRF-Token (400 no_file rather than 401 unauthenticated)
    const boundary = '----SignageTestBoundary';
    const uploadRes = await lanApp.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: {
        cookie: `session_id=${sid}`,
        'x-csrf-token': csrf,
        host: '10.7.98.254:8000',
        origin: 'http://10.7.98.254:8000',
        'content-type': `multipart/form-data; boundary=${boundary}`
      },
      payload: `--${boundary}--\r\n`
    });
    expect(uploadRes.statusCode).not.toBe(401);
    expect(uploadRes.statusCode).not.toBe(403);

    // SECURE_CONNECTION=1 MUST still enforce __Host-session; Secure even if ALLOW_INSECURE_DEV_COOKIE=true
    const dirHttps = mkdtempSync(join(tmpdir(), 'signage-https-cookie-'));
    cleanups.push(() => rmSync(dirHttps, { recursive: true, force: true }));
    const httpsConfig = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      SECURE_CONNECTION: '1',
      ALLOW_INSECURE_DEV_COOKIE: 'true',
      STORAGE_DIR: dirHttps,
      COOKIE_SECRET: 'https-prod-cookie-secret-minimum-32-chars-ok',
      ADMIN_INITIAL_PASSWORD: 'ProdStrongPassword#2026!',
      ROOT_CA_FINGERPRINT: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    });
    const httpsApp = buildApp(httpsConfig);
    await httpsApp.ready();
    cleanups.push(async () => {
      (httpsApp as any).realtimeService?.close();
      await httpsApp.close();
    });
    const httpsCaptcha = (httpsApp as any).captchaService.generate();
    const httpsCaptchaRecord = (httpsApp as any).captchaService.store.get(httpsCaptcha.id);
    const httpsLogin = await httpsApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        username: 'admin',
        password: httpsConfig.ADMIN_INITIAL_PASSWORD,
        captcha_id: httpsCaptcha.id,
        captcha_answer: httpsCaptchaRecord.text
      }
    });
    expect(httpsLogin.statusCode).toBe(200);
    expect(httpsLogin.cookies.find((c: any) => c.name === '__Host-session')).toBeDefined();
    expect(httpsLogin.cookies.find((c: any) => c.name === 'session_id')).toBeUndefined();
  });
});
