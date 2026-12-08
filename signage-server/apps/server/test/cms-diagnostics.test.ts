import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { formatRestStringToSign, signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import type { Repository } from '../src/db/repository.js';
import {
  formatDiskSpace,
  formatTemperature,
  getDiagnosticBadge
} from '../../cms/src/diagnostics.js';

const CMS_APP_TSX = resolve(import.meta.dirname, '../../cms/src/App.tsx');

// 1x1 PNG minimal valid untuk uji unggah screenshot berbasis berkas
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

describe('S1-8 — CMS: status & diagnosis perangkat (identity_unknown, revoked, degraded, disk, suhu, error_count, screenshot berkas)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function buildSignedHeaders(
    method: string,
    path: string,
    deviceId: string,
    deviceToken: string,
    privateKeyPem: string,
    bodyStr = ''
  ) {
    const tsSec = Math.floor(Date.now() / 1000);
    const nonce = `diag-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const sig = signP1363(privateKeyPem, formatRestStringToSign(method, path, tsSec, nonce, bodyStr));
    return {
      Authorization: `Device ${deviceToken}`,
      'X-Device-Id': deviceId,
      'X-Ts': String(tsSec),
      'X-Nonce': nonce,
      'X-Sig': sig
    };
  }

  async function setupAdminAndPairedScreen(app: ReturnType<typeof buildApp>) {
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;
    const authHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-Diag-01',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-arm64',
        mode: 'web',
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
        }
      }
    });
    expect(regRes.statusCode).toBe(201);
    const { device_id: deviceId, pairing_code: code, poll_token: pollToken } = regRes.json();

    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: authHeaders,
      payload: { code }
    });
    expect(pairRes.statusCode).toBe(200);

    const pollRes = await app.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${deviceId}`,
      headers: { authorization: `Poll ${pollToken}` }
    });
    const deviceToken = pollRes.json().device_token as string;

    return { authHeaders, deviceId, deviceToken, privateKey: keys.privateKey };
  }

  it('menyimpan telemetri (disk, suhu, error_count) & menandai status degraded, revoked, identity_unknown, serta screenshot dari berkas', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s18-diag-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-8-diagnostics-cookie-secret-minimum-32-chars'
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService.close();
      await app.close();
    });

    const { authHeaders, deviceId, deviceToken, privateKey } = await setupAdminAndPairedScreen(app);

    // 1. Kirim telemetri sehat (disk 2 GiB, suhu 54.2 °C, error_count 0)
    const healthyStatusBody = JSON.stringify({
      state: 'playing',
      now_playing: 'item-promo-1',
      free_bytes: 2 * 1024 * 1024 * 1024,
      temp_c: 54.2,
      cpu: 18,
      mem: 42,
      error_count: 0,
      failed_assets: []
    });
    const st1 = await app.inject({
      method: 'POST',
      url: '/api/v1/player/status',
      headers: {
        ...buildSignedHeaders('POST', '/api/v1/player/status', deviceId, deviceToken, privateKey, healthyStatusBody),
        'content-type': 'application/json'
      },
      payload: healthyStatusBody
    });
    expect(st1.statusCode).toBe(200);

    // Unggah screenshot (disimpan sebagai berkas di STORAGE_DIR/screenshots/)
    const uploadBody = JSON.stringify({
      type: 'screenshot',
      data: TINY_PNG_DATA_URL,
      captured_at: 1735000000000
    });
    const upRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/uploads',
      headers: {
        ...buildSignedHeaders('POST', '/api/v1/player/uploads', deviceId, deviceToken, privateKey, uploadBody),
        'content-type': 'application/json'
      },
      payload: uploadBody
    });
    expect(upRes.statusCode).toBe(200);

    const screen1Res = await app.inject({
      method: 'GET',
      url: '/api/v1/screens/screen-lobby-01',
      headers: authHeaders
    });
    expect(screen1Res.statusCode).toBe(200);
    const screen1 = screen1Res.json();
    expect(screen1.diagnostics).toBeDefined();
    expect(screen1.diagnostics.health_status).toBe('healthy');
    expect(screen1.diagnostics.free_bytes).toBe(2 * 1024 * 1024 * 1024);
    expect(screen1.diagnostics.temp_c).toBe(54.2);
    expect(screen1.diagnostics.error_count).toBe(0);
    expect(screen1.diagnostics.has_screenshot).toBe(true);
    expect(screen1.diagnostics.last_screenshot_at).toBe(1735000000000);
    expect(existsSync(join(dir, 'screenshots', 'screen-lobby-01.jpg'))).toBe(true);

    // Screenshot dibaca dari berkas oleh CMS
    const shotRes = await app.inject({
      method: 'GET',
      url: '/api/v1/screens/screen-lobby-01/screenshot',
      headers: authHeaders
    });
    expect(shotRes.statusCode).toBe(200);
    expect(shotRes.json().screenshot).toMatch(/^data:image\/(png|jpeg);base64,/);

    // 2. Kirim telemetri degraded (error_count > 0, disk rendah 128 MiB, suhu tinggi 83.5 °C)
    const degradedStatusBody = JSON.stringify({
      state: 'playing',
      now_playing: 'item-fallback',
      free_bytes: 128 * 1024 * 1024,
      temp_c: 83.5,
      error_count: 4,
      failed_assets: ['asset-bad-1']
    });
    const st2 = await app.inject({
      method: 'POST',
      url: '/api/v1/player/status',
      headers: {
        ...buildSignedHeaders('POST', '/api/v1/player/status', deviceId, deviceToken, privateKey, degradedStatusBody),
        'content-type': 'application/json'
      },
      payload: degradedStatusBody
    });
    expect(st2.statusCode).toBe(200);

    const screenDegraded = (
      await app.inject({ method: 'GET', url: '/api/v1/screens/screen-lobby-01', headers: authHeaders })
    ).json();
    expect(screenDegraded.diagnostics.health_status).toBe('degraded');
    expect(screenDegraded.diagnostics.error_count).toBe(4);
    expect(screenDegraded.diagnostics.temp_c).toBe(83.5);
    expect(screenDegraded.diagnostics.free_bytes).toBe(128 * 1024 * 1024);
    expect(screenDegraded.diagnostics.degraded_reason).toBeTruthy();

    // 3. Perangkat dicabut (revoked) -> diagnostics.health_status === 'revoked'
    const db = (app as any).db as Repository;
    const dev = await db.getDeviceById(deviceId);
    expect(dev).toBeDefined();
    dev!.revoked_at = Date.now();
    await db.saveDevice(dev!);

    const screenRevoked = (
      await app.inject({ method: 'GET', url: '/api/v1/screens/screen-lobby-01', headers: authHeaders })
    ).json();
    expect(screenRevoked.diagnostics.health_status).toBe('revoked');
    expect(screenRevoked.diagnostics.identity_status).toBe('revoked');

    // 4. Layar kedua dengan device_id tak dikenal (identity_unknown)
    const unknownScreenRes = await app.inject({
      method: 'POST',
      url: '/api/v1/screens',
      headers: authHeaders,
      payload: { id: 'screen-ghost-01', name: 'Layar Ghost' }
    });
    expect(unknownScreenRes.statusCode).toBe(200);
    const ghostScreen = await db.getScreenById('screen-ghost-01');
    ghostScreen!.device_id = 'dev-missing-from-db';
    await db.saveScreen(ghostScreen!);

    const listRes = await app.inject({ method: 'GET', url: '/api/v1/screens', headers: authHeaders });
    expect(listRes.statusCode).toBe(200);
    const list = listRes.json() as any[];
    const ghost = list.find((s) => s.id === 'screen-ghost-01');
    expect(ghost.diagnostics.health_status).toBe('identity_unknown');
    expect(ghost.diagnostics.identity_status).toBe('identity_unknown');
  });

  it('helper CMS diagnostics.ts dan App.tsx menampilkan identity_unknown, revoked, degraded, ruang disk, suhu, error_count, dan screenshot berkas', () => {
    expect(getDiagnosticBadge({ status: 'playing', diagnostics: { health_status: 'revoked' } })).toMatchObject({
      code: 'revoked',
      label: 'REVOKED'
    });
    expect(
      getDiagnosticBadge({ status: 'offline', diagnostics: { health_status: 'identity_unknown' } })
    ).toMatchObject({
      code: 'identity_unknown',
      label: 'IDENTITY UNKNOWN'
    });
    expect(
      getDiagnosticBadge({ status: 'playing', diagnostics: { health_status: 'degraded', error_count: 3 } })
    ).toMatchObject({
      code: 'degraded',
      label: 'DEGRADED'
    });

    expect(formatDiskSpace(2 * 1024 * 1024 * 1024)).toContain('2.00 GB');
    expect(formatDiskSpace(256 * 1024 * 1024)).toContain('256 MB');
    expect(formatDiskSpace(null)).toBe('—');

    expect(formatTemperature(52.4)).toBe('52.4 °C');
    expect(formatTemperature(null)).toBe('—');

    const cmsSrc = readFileSync(CMS_APP_TSX, 'utf8');
    expect(cmsSrc).toContain('getDiagnosticBadge');
    expect(cmsSrc).toContain('formatDiskSpace');
    expect(cmsSrc).toContain('formatTemperature');
    expect(cmsSrc).toContain('error_count');
    expect(cmsSrc).toContain('/screenshot');
  });
});
