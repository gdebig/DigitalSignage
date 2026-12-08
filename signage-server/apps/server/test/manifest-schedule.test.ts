import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  formatRestStringToSign,
  manifestSchema,
  signP1363,
  verifyManifestObject
} from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';

describe('S2-1 — Jadwal & Validitas Manifest (schedule, valid_from/valid_to, fallback_all_media=false, Golden)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function createTestServer(extraEnv: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s2-1-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's2-1-cookie-secret-at-least-32-chars-long',
      ...extraEnv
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
    expect(loginRes.statusCode).toBe(200);
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;
    const cmsHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    // Daftarkan & pasangkan 1 perangkat ke screen-lobby-01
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
        node_name: 'Node-S21',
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
      headers: cmsHeaders,
      payload: { code }
    });

    const pollRes = await app.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${deviceId}`,
      headers: { Authorization: `Poll ${pollToken}` }
    });
    const deviceToken = pollRes.json().device_token as string;

    const fetchManifest = async () => {
      const path = '/api/v1/player/manifest';
      const ts = Math.floor(Date.now() / 1000);
      const nonce = `n-${Math.random().toString(36).slice(2)}`;
      const sig = signP1363(devKeys.privateKey, formatRestStringToSign('GET', path, ts, nonce, ''));
      return app.inject({
        method: 'GET',
        url: path,
        headers: {
          Authorization: `Device ${deviceToken}`,
          'X-Device-Id': deviceId,
          'X-Ts': String(ts),
          'X-Nonce': nonce,
          'X-Sig': sig
        }
      });
    };

    const db = (app as any).db;
    const keyService = (app as any).keyService;
    return { app, db, keyService, cmsHeaders, fetchManifest };
  }

  it('disables fallback-all-media by default (MANIFEST_FALLBACK_ALL_MEDIA=false) and only enables it when explicitly configured', async () => {
    // 1. Default: fallback_all_media = false -> walau DB punya media, layar tanpa playlist harus dapat children: []
    const { app, db, fetchManifest } = await createTestServer();
    await db.saveMedia({
      id: 'media-orphan-1',
      name: 'Orphan.jpg',
      type: 'image',
      mime: 'image/jpeg',
      size: 1234,
      sha256: 'a'.repeat(64),
      path: '/tmp/orphan.jpg',
      meta: {},
      created_at: 1700000000000
    });
    await (app as any).manifestService.invalidateManifest('screen-lobby-01');

    const resDefault = await fetchManifest();
    expect(resDefault.statusCode).toBe(200);
    const mDefault = resDefault.json();
    expect(mDefault.items[mDefault.root].children).toEqual([]);
    expect(Object.keys(mDefault.assets)).toEqual([]);

    // 2. Opt-in eksplisit MANIFEST_FALLBACK_ALL_MEDIA=true -> semua media masuk sebagai cadangan
    const { app: app2, db: db2, fetchManifest: fetchManifest2 } = await createTestServer({
      MANIFEST_FALLBACK_ALL_MEDIA: 'true'
    });
    await db2.saveMedia({
      id: 'media-orphan-2',
      name: 'Orphan2.jpg',
      type: 'image',
      mime: 'image/jpeg',
      size: 2048,
      sha256: 'b'.repeat(64),
      path: '/tmp/orphan2.jpg',
      meta: {},
      created_at: 1700000000000
    });
    await (app2 as any).manifestService.invalidateManifest('screen-lobby-01');

    const resFallback = await fetchManifest2();
    expect(resFallback.statusCode).toBe(200);
    const mFallback = resFallback.json();
    expect(mFallback.items[mFallback.root].children).toEqual(['item-media-orphan-2']);
    expect(mFallback.assets['b'.repeat(64)]).toBeDefined();
  });

  it('persists and emits schedule{rrule,start,end} and valid_from/valid_to into signed golden manifest and rejects invalid timestamps', async () => {
    const { app, db, keyService, cmsHeaders, fetchManifest } = await createTestServer();

    const shaPromo = '1'.repeat(64);
    const shaAlways = '2'.repeat(64);
    await db.saveMedia({
      id: 'media-promo',
      name: 'PromoPagi.jpg',
      type: 'image',
      mime: 'image/jpeg',
      size: 4096,
      sha256: shaPromo,
      path: '/tmp/promo.jpg',
      meta: {},
      created_at: 1700000000000
    });
    await db.saveMedia({
      id: 'media-always',
      name: 'DefaultLoop.mp4',
      type: 'video',
      mime: 'video/mp4',
      size: 8192,
      sha256: shaAlways,
      path: '/tmp/always.mp4',
      meta: {},
      created_at: 1700000000000
    });

    // Tolak playlist dengan valid_from tidak valid (400)
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/v1/playlists',
      headers: cmsHeaders,
      payload: {
        name: 'Bad Schedule',
        items: [
          {
            id: 'pi-bad',
            media_id: 'media-promo',
            duration: 10,
            valid_from: 'not-a-date'
          }
        ]
      }
    });
    expect(badRes.statusCode).toBe(400);

    // Buat playlist valid dengan schedule + valid_from/valid_to
    const plRes = await app.inject({
      method: 'POST',
      url: '/api/v1/playlists',
      headers: cmsHeaders,
      payload: {
        id: 'pl-golden',
        name: 'Golden Scheduled Playlist',
        items: [
          {
            id: 'pi-1',
            media_id: 'media-promo',
            duration: 15,
            priority: 20,
            schedule: {
              rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8,9,10',
              start: '2026-01-01T00:00:00Z',
              end: '2026-12-31T23:59:59Z'
            },
            valid_from: '2026-06-01T00:00:00Z',
            valid_to: '2026-06-30T23:59:59Z'
          },
          {
            id: 'pi-2',
            media_id: 'media-always',
            duration: 30,
            priority: 10
          }
        ]
      }
    });
    expect(plRes.statusCode).toBe(200);

    // Tetapkan playlist ke screen-lobby-01
    const assignRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/screens/screen-lobby-01',
      headers: cmsHeaders,
      payload: { playlist_id: 'pl-golden' }
    });
    expect(assignRes.statusCode).toBe(200);

    // Ambil manifest bertanda tangan
    const res1 = await fetchManifest();
    expect(res1.statusCode).toBe(200);
    const manifest = res1.json();

    // Validasi skema protokol & tanda tangan ES256
    const parsed = manifestSchema.parse(manifest);
    expect(verifyManifestObject(keyService.getPublicKeyPem(), parsed)).toBe(true);

    // Uji manifest golden (struktur eksak root, items, schedule, valid_from/valid_to, assets)
    expect(parsed.root).toBe('root-playlist');
    expect(parsed.items['root-playlist']).toEqual({
      id: 'root-playlist',
      type: 'playlist',
      priority: 0,
      children: ['item-media-promo-0', 'item-media-always-1']
    });
    expect(parsed.items['item-media-promo-0']).toEqual({
      id: 'item-media-promo-0',
      type: 'image',
      priority: 20,
      duration: 15,
      asset_id: shaPromo,
      schedule: {
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8,9,10',
        start: '2026-01-01T00:00:00Z',
        end: '2026-12-31T23:59:59Z'
      },
      valid_from: '2026-06-01T00:00:00Z',
      valid_to: '2026-06-30T23:59:59Z'
    });
    expect(parsed.items['item-media-always-1']).toEqual({
      id: 'item-media-always-1',
      type: 'video',
      priority: 10,
      duration: 30,
      asset_id: shaAlways
    });
    expect(parsed.assets[shaPromo]).toEqual({
      url: '/api/v1/player/assets/media-promo',
      size: 4096,
      sha256: shaPromo,
      mime: 'image/jpeg'
    });

    // Determinisme version hash saat manifest dibangun ulang tanpa perubahan konten
    const rebuilt = await (app as any).manifestService.invalidateManifest('screen-lobby-01');
    expect(rebuilt.version).toBe(parsed.version);
  });
});
