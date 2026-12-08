import { describe, it, expect, afterEach } from 'vitest';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { renderAvahiServiceXml } from '../src/provisioning/mdns.js';

describe('S2-4 — Provisioning (enrollment_token sekali pakai/berumur, auto-pair ke grup & mDNS _signage._tcp)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeDevicePayload(nodeName: string, enrollmentToken?: string) {
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });
    return {
      node_name: nodeName,
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      public_key: pubJwk,
      platform: 'linux-arm64',
      mode: 'host',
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
      },
      ...(enrollmentToken ? { enrollment_token: enrollmentToken } : {})
    };
  }

  it('issues single-use/expiring enrollment_token (hashed at rest), auto-pairs node into target group, and rejects reuse or revocation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s2-4-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's2-4-cookie-secret-minimum-32-chars-long'
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      await app.close();
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;
    const adminHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    // 1. Buat grup target
    const grpRes = await app.inject({
      method: 'POST',
      url: '/api/v1/groups',
      headers: adminHeaders,
      payload: { id: 'grp-branch-a', name: 'Cabang A' }
    });
    expect(grpRes.statusCode).toBe(200);

    // 2. Tanpa sesi admin ditolak 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/provisioning/tokens',
      payload: { group_id: 'grp-branch-a' }
    });
    expect(unauth.statusCode).toBe(401);

    // 3. Terbitkan enrollment_token sekali pakai (max_uses=1, ttl_minutes=60)
    const tokRes = await app.inject({
      method: 'POST',
      url: '/api/v1/provisioning/tokens',
      headers: adminHeaders,
      payload: {
        group_id: 'grp-branch-a',
        max_uses: 1,
        ttl_minutes: 60,
        name_prefix: 'CabangA'
      }
    });
    expect(tokRes.statusCode).toBe(201);
    const createdTok = tokRes.json();
    expect(createdTok.token).toMatch(/^enr_/);
    expect(createdTok.group_id).toBe('grp-branch-a');
    expect(createdTok.max_uses).toBe(1);

    // Pastikan plaintext token tidak muncul di GET /api/v1/provisioning/tokens maupun berkas disk
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/provisioning/tokens',
      headers: adminHeaders
    });
    expect(listRes.statusCode).toBe(200);
    expect(JSON.stringify(listRes.json())).not.toContain(createdTok.token);
    const diskRaw = readFileSync(join(dir, 'enrollment-tokens.json'), 'utf8');
    expect(diskRaw).not.toContain(createdTok.token);

    // 4. Node mendaftar dengan enrollment_token -> auto-pair langsung ke grup grp-branch-a
    const reg1 = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: makeDevicePayload('CabangA-TV01', createdTok.token)
    });
    expect(reg1.statusCode).toBe(201);
    const reg1Json = reg1.json();
    expect(reg1Json.auto_paired).toBe(true);
    expect(reg1Json.group_id).toBe('grp-branch-a');
    expect(reg1Json.screen_id).toBeTruthy();
    expect(reg1Json.device_token).toBeTruthy();
    expect(Array.isArray(reg1Json.server_signing_keys)).toBe(true);

    // Layar baru tercatat di grup target & terpasang ke device_id
    const createdScreen = await (app as any).db.getScreenById(reg1Json.screen_id);
    expect(createdScreen?.group_id).toBe('grp-branch-a');
    expect(createdScreen?.device_id).toBe(reg1Json.device_id);

    // Poll pairing juga langsung mengembalikan status 'paired'
    const poll1 = await app.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${reg1Json.device_id}`,
      headers: { Authorization: `Poll ${reg1Json.poll_token}` }
    });
    expect(poll1.statusCode).toBe(200);
    expect(poll1.json().status).toBe('paired');

    // 5. Penggunaan ulang token sekali pakai -> DITOLAK 401
    const regReuse = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: makeDevicePayload('CabangA-TV02', createdTok.token)
    });
    expect(regReuse.statusCode).toBe(401);
    expect(regReuse.json().code).toBe('invalid_enrollment_token');

    // 6. Token yang dicabut via DELETE -> DITOLAK 401
    const tok2Res = await app.inject({
      method: 'POST',
      url: '/api/v1/provisioning/tokens',
      headers: adminHeaders,
      payload: { group_id: 'grp-branch-a', max_uses: 5, ttl_minutes: 60 }
    });
    const tok2 = tok2Res.json();
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/v1/provisioning/tokens/${tok2.id}`,
      headers: adminHeaders
    });
    expect(delRes.statusCode).toBe(200);

    const regRevoked = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: makeDevicePayload('CabangA-TV03', tok2.token)
    });
    expect(regRevoked.statusCode).toBe(401);
  });

  it('provides mDNS _signage._tcp Avahi service descriptor and XML renderer', () => {
    const avahiFile = resolve(import.meta.dirname, '../../../deploy/avahi-signage.service');
    expect(existsSync(avahiFile)).toBe(true);
    const content = readFileSync(avahiFile, 'utf8');
    expect(content).toContain('<type>_signage._tcp</type>');
    expect(content).toContain('<port>443</port>');

    const rendered = renderAvahiServiceXml({
      name: 'Signage CMS',
      port: 443,
      caFingerprint: 'a'.repeat(64)
    });
    expect(rendered).toContain('<type>_signage._tcp</type>');
    expect(rendered).toContain(`ca_fp=${'a'.repeat(64)}`);
  });
});
