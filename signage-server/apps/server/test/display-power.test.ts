import { describe, it, expect, afterEach } from 'vitest';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  formatRestStringToSign,
  manifestSchema,
  signP1363,
  verifyCommandObject
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import {
  formatDisplayPowerBadge,
  formatPowerScheduleSummary,
  validatePowerWindow
} from '../../cms/src/power-schedule.js';

describe('S2-3 — Daya Layar (policy.power, cmd.power, display.desired/actual & UI Jadwal CMS)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupPairedServer() {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s2-3-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's2-3-cookie-secret-minimum-32-chars-long'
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

    const devKeys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const devJwk = createPublicKey(devKeys.publicKey).export({ format: 'jwk' });

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-S23',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: devJwk,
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
        }
      }
    });
    const { device_id: deviceId, pairing_code: code, poll_token: pollToken } = regRes.json();

    await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: adminHeaders,
      payload: { code }
    });
    const pollRes = await app.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${deviceId}`,
      headers: { Authorization: `Poll ${pollToken}` }
    });
    const deviceToken = pollRes.json().device_token as string;

    const signRest = (method: string, path: string, body = '') => {
      const ts = Math.floor(Date.now() / 1000);
      const nonce = `n-${Math.random().toString(36).slice(2)}`;
      const sig = signP1363(devKeys.privateKey, formatRestStringToSign(method, path, ts, nonce, body));
      return {
        Authorization: `Device ${deviceToken}`,
        'X-Device-Id': deviceId,
        'X-Ts': String(ts),
        'X-Nonce': nonce,
        'X-Sig': sig,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      };
    };

    return { app, adminHeaders, deviceId, signRest };
  }

  it('persists policy.power{windows[], tz} into signed manifest, signs cmd.power, and exposes display.desired/actual in screen diagnostics', async () => {
    const { app, adminHeaders, deviceId, signRest } = await setupPairedServer();

    // 1. Tolak policy.power dengan format jam tidak valid (400)
    const badPolicyRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/screens/screen-lobby-01',
      headers: adminHeaders,
      payload: {
        policy: {
          power: {
            tz: 'Asia/Jakarta',
            windows: [{ on: '25:99', off: '22:00' }]
          }
        }
      }
    });
    expect(badPolicyRes.statusCode).toBe(400);

    // 2. Simpan policy.power valid -> masuk ke manifest bertanda tangan
    const powerPolicy = {
      tz: 'Asia/Jakarta',
      windows: [
        { days: ['MO', 'TU', 'WE', 'TH', 'FR'], on: '07:30', off: '21:00' }
      ]
    };
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/screens/screen-lobby-01',
      headers: adminHeaders,
      payload: { policy: { power: powerPolicy } }
    });
    expect(putRes.statusCode).toBe(200);

    const manifestRes = await app.inject({
      method: 'GET',
      url: '/api/v1/player/manifest',
      headers: signRest('GET', '/api/v1/player/manifest')
    });
    expect(manifestRes.statusCode).toBe(200);
    const parsedManifest = manifestSchema.parse(manifestRes.json());
    expect(parsedManifest.policy.power).toEqual(powerPolicy);

    // 3. cmd.power menolak state tidak valid (400), menerima 'standby'/'on' dan mengantrekan perintah bertanda tangan ES256
    const badCmd = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/commands',
      headers: adminHeaders,
      payload: { cmd: 'cmd.power', params: { state: 'explode' } }
    });
    expect(badCmd.statusCode).toBe(400);

    const okCmd = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/commands',
      headers: adminHeaders,
      payload: { cmd: 'cmd.power', params: { state: 'standby' } }
    });
    expect(okCmd.statusCode).toBe(200);

    const pending = await (app as any).db.listPendingCommands(deviceId);
    const powerCmd = pending.find((c: any) => (c.payload?.p?.cmd ?? c.payload?.cmd) === 'cmd.power');
    expect(powerCmd).toBeDefined();
    const { key: _ignoredKey, ...signedCmd } = powerCmd.payload?.p ?? powerCmd.payload;
    expect(signedCmd.state ?? signedCmd.params?.state).toBe('standby');
    expect(verifyCommandObject((app as any).keyService.getPublicKeyPem(), signedCmd)).toBe(true);

    // 4. Node melaporkan display.desired/actual lewat POST /api/v1/player/status -> tampil di GET /api/v1/screens/:id
    const statusBody = JSON.stringify({
      state: 'playing',
      now_playing: null,
      free_bytes: 5_000_000_000,
      failed_assets: [],
      display: { desired: 'standby', actual: 'standby' }
    });
    const stRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/status',
      headers: signRest('POST', '/api/v1/player/status', statusBody),
      payload: statusBody
    });
    expect(stRes.statusCode).toBe(200);

    const screenRes = await app.inject({
      method: 'GET',
      url: '/api/v1/screens/screen-lobby-01',
      headers: adminHeaders
    });
    expect(screenRes.statusCode).toBe(200);
    expect(screenRes.json().diagnostics?.display).toEqual({
      desired: 'standby',
      actual: 'standby'
    });
  });

  it('provides CMS power schedule helpers and integrates power schedule & cmd.power controls into CMS App.tsx', () => {
    expect(validatePowerWindow({ on: '07:00', off: '21:00', days: ['MO', 'TU'] })).toBe(true);
    expect(validatePowerWindow({ on: '99:00', off: '21:00' })).toBe(false);

    const summary = formatPowerScheduleSummary({
      tz: 'Asia/Jakarta',
      windows: [{ days: ['MO', 'FR'], on: '08:00', off: '20:00' }]
    });
    expect(summary).toContain('08:00');
    expect(summary).toContain('20:00');
    expect(summary).toContain('Asia/Jakarta');

    const badge = formatDisplayPowerBadge({ desired: 'on', actual: 'standby' });
    expect(badge.mismatch).toBe(true);
    expect(badge.label).toMatch(/on.*standby/i);

    const cmsAppSrc = readFileSync(resolve(import.meta.dirname, '../../cms/src/App.tsx'), 'utf8');
    expect(cmsAppSrc).toContain('cmd.power');
    expect(cmsAppSrc).toContain('formatDisplayPowerBadge');
    expect(cmsAppSrc).toContain('formatPowerScheduleSummary');
  });
});
