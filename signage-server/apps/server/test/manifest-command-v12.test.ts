import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  manifestSchema,
  signP1363,
  verifyCommandObject,
  verifyManifestObject
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { hashDeviceToken } from '../src/security/secrets.js';

describe('SK1-4 — Manifest & Perintah Bertanda Tangan v1.2 (SC-07 / SC-08)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupApp() {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-4-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sk1-4-cookie-secret-minimum-32-chars-long'
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      await app.close();
    });
    return { app, config, dir };
  }

  it('SC-07: emits screen_id, monotonic per-screen serial, and issued_at inside signed manifests', async () => {
    const { app } = await setupApp();
    const manifestService = (app as any).manifestService;
    const keyService = (app as any).keyService;
    const db = (app as any).db;

    const { manifest: m1 } = await manifestService.getManifestForScreen('screen-lobby-01');
    expect(manifestSchema.safeParse(m1).success).toBe(true);
    expect(verifyManifestObject(keyService.getPublicKeyPem(), m1)).toBe(true);
    expect(m1.screen_id).toBe('screen-lobby-01');
    expect(typeof m1.serial).toBe('number');
    expect(m1.serial).toBeGreaterThanOrEqual(1);
    expect(typeof m1.issued_at).toBe('number');

    const m2 = await manifestService.invalidateManifest('screen-lobby-01');
    expect(verifyManifestObject(keyService.getPublicKeyPem(), m2)).toBe(true);
    expect(m2.screen_id).toBe('screen-lobby-01');
    expect(m2.serial).toBe(m1.serial + 1);
    expect(m2.version).toBe(m1.version); // hash konten tetap deterministik

    // Serial tersimpan pada screen di DB
    const storedScreen = await db.getScreenById('screen-lobby-01');
    expect(storedScreen.manifest_serial).toBe(m2.serial);
  });

  it('SC-08: signs command envelope with {command_id, device_id, issued_at, expires_at}, drops expired pending commands, and restricts impactful commands to Admin', async () => {
    const { app, config } = await setupApp();
    const db = (app as any).db;
    const keyService = (app as any).keyService;
    const realtimeService = (app as any).realtimeService;

    // Seed paired device
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const deviceId = 'dev-cmd-v12';
    await db.saveDevice({
      id: deviceId,
      public_key: publicKey.export({ format: 'jwk' }),
      token_hash: hashDeviceToken('tok-cmd-v12-secret-32-chars-minimum'),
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
    const screen = await db.getScreenById('screen-lobby-01');
    screen.device_id = deviceId;
    await db.saveScreen(screen);

    // 1. Offline command -> queued with expires_at (<= 24h) and signed envelope fields
    const sentOffline = await realtimeService.sendCommand('screen-lobby-01', 'cmd.reload', {});
    expect(sentOffline).toBe(false);
    const queued = await db.getPendingCommandsForDevice(deviceId);
    expect(queued).toHaveLength(1);
    expect(typeof queued[0].expires_at).toBe('number');
    expect(queued[0].expires_at! - queued[0].created_at).toBeLessThanOrEqual(24 * 3600 * 1000 + 1000);

    const offlinePayload = queued[0].payload.p;
    expect(offlinePayload.device_id).toBe(deviceId);
    expect(typeof offlinePayload.command_id).toBe('string');
    expect(offlinePayload.command_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(typeof offlinePayload.issued_at).toBe('number');
    expect(typeof offlinePayload.expires_at).toBe('number');
    const { key: _k1, ...signedOfflineCmd } = offlinePayload;
    expect(verifyCommandObject(keyService.getPublicKeyPem(), signedOfflineCmd)).toBe(true);

    // 2. Seed an already-expired pending command -> MUST be skipped on WS reconnect
    await db.savePendingCommand({
      id: 'cmd-expired-01',
      screen_id: 'screen-lobby-01',
      device_id: deviceId,
      payload: {
        v: 1,
        t: 'cmd.reboot',
        id: 'cmd-expired-01',
        ts: Date.now() - 100_000,
        p: {
          cmd: 'cmd.reboot',
          command_id: randomUUID(),
          device_id: deviceId,
          issued_at: Date.now() - 100_000,
          expires_at: Date.now() - 1000
        }
      },
      created_at: Date.now() - 100_000,
      expires_at: Date.now() - 1000
    });

    // Connect device via WS -> receives valid queued cmd.reload, NEVER receives cmd-expired-01
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(`${address.replace(/^http/, 'ws')}/ws/player`);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {}
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const received: any[] = [];
    ws.on('message', (d) => received.push(JSON.parse(d.toString())));

    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomUUID();
    ws.send(
      JSON.stringify({
        v: 1,
        t: 'hello',
        id: 'h-1',
        ts: Date.now(),
        p: {
          device_id: deviceId,
          ts,
          nonce,
          sig: signP1363(privateKey, `${deviceId}\n${ts}\n${nonce}`)
        }
      })
    );
    await new Promise((r) => setTimeout(r, 150));

    expect(received.some((m) => m.t === 'cmd.reload')).toBe(true);
    expect(received.some((m) => m.id === 'cmd-expired-01')).toBe(false);

    // 3. Online live command -> expires_at <= 2 minutes (120_000 ms)
    const sentLive = await realtimeService.sendCommand('screen-lobby-01', 'cmd.check', {});
    expect(sentLive).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    const liveMsg = received.find((m) => m.t === 'cmd.check');
    expect(liveMsg).toBeDefined();
    expect(liveMsg.p.expires_at - liveMsg.p.issued_at).toBeLessThanOrEqual(2 * 60 * 1000 + 1000);
    const { key: _k2, ...signedLiveCmd } = liveMsg.p;
    expect(verifyCommandObject(keyService.getPublicKeyPem(), signedLiveCmd)).toBe(true);

    // 4. Impactful command (cmd.reboot) restricted to Admin (Contributor -> 403)
    const adminLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const adminCookie = adminLogin.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const adminCsrf = adminLogin.json().csrf_token;
    const adminHeaders = { cookie: `__Host-session=${adminCookie}`, 'x-csrf-token': adminCsrf };

    await app.inject({
      method: 'POST',
      url: '/api/v1/users',
      headers: adminHeaders,
      payload: {
        username: 'contrib_sc08',
        password: 'StrongContribPass#2026',
        role: 'contributor',
        allowed_groups: ['group-lobby']
      }
    });
    const cLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'contrib_sc08', password: 'StrongContribPass#2026' }
    });
    const cCookie = cLogin.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const cCsrf = cLogin.json().csrf_token;

    const contribReboot = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/commands',
      headers: { cookie: `__Host-session=${cCookie}`, 'x-csrf-token': cCsrf },
      payload: { cmd: 'cmd.reboot' }
    });
    expect(contribReboot.statusCode).toBe(403);

    const adminReboot = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/commands',
      headers: adminHeaders,
      payload: { cmd: 'cmd.reboot' }
    });
    expect(adminReboot.statusCode).toBe(200);
  });
});
