import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { formatRestStringToSignV2, signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { hashDeviceToken } from '../src/security/secrets.js';
import { redactSecrets, verifyAuditChain } from '../src/security/audit-chain.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PG_AUDIT_ROLE_SQL_PATH = resolve(__dirname, '../../../deploy/pg-audit-role.sql');

describe('SK1-6 — Audit Tahan-Ubah (SEC-T12 / SV-20), Peringatan Keamanan (SV-21 / SC-21), & Redaksi Log (SV-22)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupApp(extraEnv: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-6-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sk1-6-cookie-secret-minimum-32-chars-long',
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

  it('SEC-T12 / SV-20: hash-chains every audit entry, detects single-row tampering, and ships PostgreSQL append-only role SQL', async () => {
    const { app, config } = await setupApp();
    const db = (app as any).db;

    // 1. Login & lakukan beberapa aksi admin untuk membentuk rantai audit
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token;
    const headers = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers,
      payload: { username: 'aud_user_1', password: 'StrongAuditPass#2026', role: 'user' }
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/provisioning/tokens',
      headers,
      payload: { max_uses: 1, ttl_minutes: 30 }
    });

    // Verifikasi rantai audit utuh
    const verifyOk = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/verify',
      headers
    });
    expect(verifyOk.statusCode).toBe(200);
    expect(verifyOk.json().ok).toBe(true);
    expect(verifyOk.json().total).toBeGreaterThanOrEqual(3);

    // 2. SEC-T12: Ubah 1 karakter pada baris audit pertama di penyimpanan -> verifikasi WAJIB GAGAL & memicu peringatan
    db.auditLogs[0].action = 'tampered_login';
    const localVerify = verifyAuditChain(db.auditLogs);
    expect(localVerify.ok).toBe(false);
    expect(localVerify.brokenIndex).toBe(0);

    const verifyFail = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/verify',
      headers
    });
    expect(verifyFail.statusCode).toBe(200);
    expect(verifyFail.json().ok).toBe(false);
    expect(verifyFail.json().brokenIndex).toBe(0);

    const secAlertsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/security/alerts',
      headers
    });
    expect(secAlertsRes.statusCode).toBe(200);
    const secAlerts = secAlertsRes.json();
    expect(secAlerts.audit_chain.ok).toBe(false);
    expect(secAlerts.security_alerts.some((a: any) => a.kind === 'audit_chain_tampered')).toBe(true);

    // 3. Verifikasi artefak peran PostgreSQL tanpa UPDATE/DELETE
    const roleSql = readFileSync(PG_AUDIT_ROLE_SQL_PATH, 'utf8');
    expect(roleSql).toMatch(/REVOKE\s+UPDATE,\s*DELETE/i);
    expect(roleSql).toContain('audit_log');
  });

  it('SV-21 / SC-21 & SV-22: triggers alerts on 5 failed logins, new admin IP, and nonce replay, while redacting secrets from logs', async () => {
    const { app, config } = await setupApp({ TRUST_PROXY: '127.0.0.1' });
    const db = (app as any).db;

    // 1. SV-22 Redaksi rahasia terstruktur
    const redacted = redactSecrets({
      username: 'admin',
      password: 'SuperSecretPassword123!',
      authorization: 'Device dev_tok_abcdef1234567890abcdef1234567890',
      nested: {
        totp_secret: 'JBSWY3DPEHPK3PXP',
        note: 'Bearer eyJhbGciOi.secret.token and dev_tok_9999888877776666',
        safe_flag: true
      }
    });
    expect(redacted.username).toBe('admin');
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.authorization).toBe('[REDACTED]');
    expect(redacted.nested.totp_secret).toBe('[REDACTED]');
    expect(redacted.nested.note).not.toContain('eyJhbGciOi');
    expect(redacted.nested.note).not.toContain('dev_tok_9999888877776666');
    expect(redacted.nested.safe_flag).toBe(true);

    // 2. Login Admin dari IP 1 (198.51.100.10) lalu IP 2 (198.51.100.20) -> peringatan admin_new_ip
    const login1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' },
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    expect(login1.statusCode).toBe(200);

    const login2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.20' },
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    expect(login2.statusCode).toBe(200);
    const cookie = login2.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = login2.json().csrf_token;
    const headers = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    // 3. 5 percobaan login gagal -> peringatan brute_force_login
    for (let i = 0; i < 5; i++) {
      await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '203.0.113.55' },
        payload: { username: 'victim_user', password: 'WrongPassword#2026' }
      });
    }

    // 4. Replay nonce perangkat -> peringatan replay_detected (SC-21)
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const devToken = 'tok-sk1-6-replay-test-32-chars-min';
    await db.saveDevice({
      id: 'dev-sk1-6',
      public_key: publicKey.export({ format: 'jwk' }),
      token_hash: hashDeviceToken(devToken),
      platform: 'linux',
      mode: 'browser',
      version: '1.2.0',
      capabilities: {
        codecs: ['h264'],
        max_resolution: [1920, 1080],
        audio_out: 'hdmi',
        hls: true,
        webrtc: false,
        service_worker: false,
        wake_lock: false,
        mediacaps: {}
      },
      created_at: Date.now()
    });
    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomUUID();
    const sig = signP1363(
      privateKey,
      formatRestStringToSignV2('GET', '/api/v1/player/check', 'dev-sk1-6', ts, nonce, '')
    );
    const devHeaders = {
      authorization: `Device ${devToken}`,
      'x-device-id': 'dev-sk1-6',
      'x-ts': String(ts),
      'x-nonce': nonce,
      'x-sig-ver': '2',
      'x-sig': sig
    };
    expect((await app.inject({ method: 'GET', url: '/api/v1/player/check', headers: devHeaders })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/player/check', headers: devHeaders })).statusCode).toBe(409);

    const secAlertsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/security/alerts',
      headers
    });
    expect(secAlertsRes.statusCode).toBe(200);
    const kinds = new Set(secAlertsRes.json().security_alerts.map((a: any) => a.kind));
    expect(kinds.has('admin_new_ip')).toBe(true);
    expect(kinds.has('brute_force_login')).toBe(true);
    expect(kinds.has('replay_detected')).toBe(true);
  });
});
