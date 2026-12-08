import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Repository } from '../src/db/repository.js';
import { JsonRepository } from '../src/db/json-repository.js';
import { Database } from '../src/db/database.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';

const SRC_ROOT = resolve(import.meta.dirname, '../src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Suite uji kontrak Repository (siap dipakai ulang pada S1-2 untuk JsonRepository & PgRepository).
 */
export function runRepositoryContractSuite(
  label: string,
  factory: () => { repo: Repository; cleanup: () => void | Promise<void> }
) {
  describe(`Repository Contract Suite — ${label}`, () => {
    const cleanups: Array<() => void | Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!();
      }
    });

    it('mendukung seluruh 14 domain CRUD, screenshot, healthz, dan lifecycle close', () => {
      const { repo, cleanup } = factory();
      cleanups.push(cleanup);

      expect(repo.isHealthy()).toBe(true);

      // 1. Users
      repo.saveUser({
        id: 'u-1',
        username: 'alice',
        password_hash: 'hash-alice',
        role: 'contributor',
        totp_enabled: false,
        created_at: 1000
      });
      expect(repo.getUserById('u-1')?.username).toBe('alice');
      expect(repo.getUserByUsername('alice')?.id).toBe('u-1');
      expect(repo.listUsers().some((u) => u.id === 'u-1')).toBe(true);

      // 2. Sessions (termasuk kedaluwarsa otomatis)
      repo.createSession({
        id: 'sess-valid',
        user_id: 'u-1',
        csrf_token: 'csrf-1',
        expires_at: Date.now() + 60_000
      });
      repo.createSession({
        id: 'sess-expired',
        user_id: 'u-1',
        csrf_token: 'csrf-2',
        expires_at: Date.now() - 1000
      });
      expect(repo.getSession('sess-valid')?.csrf_token).toBe('csrf-1');
      expect(repo.getSession('sess-expired')).toBeUndefined();
      repo.deleteSession('sess-valid');
      expect(repo.getSession('sess-valid')).toBeUndefined();

      // 3. Groups
      repo.saveGroup({
        id: 'g-1',
        name: 'Floor 2',
        playlist_id: 'pl-1',
        created_at: 1000
      });
      expect(repo.getGroupById('g-1')?.name).toBe('Floor 2');
      expect(repo.listGroups().some((g) => g.id === 'g-1')).toBe(true);

      // 4. Playlists
      repo.savePlaylist({
        id: 'pl-1',
        name: 'Promo Pagi',
        items: [{ id: 'it-1', media_id: 'm-1', duration: 10 }],
        created_at: 1000,
        updated_at: 1000
      });
      expect(repo.getPlaylistById('pl-1')?.name).toBe('Promo Pagi');
      expect(repo.listPlaylists().some((p) => p.id === 'pl-1')).toBe(true);

      // 5. Screens + Screenshot
      repo.saveScreen({
        id: 'scr-1',
        name: 'Lobby TV',
        group_id: 'g-1',
        playlist_id: 'pl-1',
        orientation: 'landscape',
        timezone: 'Asia/Jakarta',
        critical: false,
        device_id: 'dev-1',
        status: 'playing',
        created_at: 1000
      });
      expect(repo.getScreenById('scr-1')?.name).toBe('Lobby TV');
      expect(repo.getScreenByDeviceId('dev-1')?.id).toBe('scr-1');
      expect(repo.listScreens().some((s) => s.id === 'scr-1')).toBe(true);

      const tinyJpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
      const updatedScreen = repo.saveScreenScreenshot('scr-1', tinyJpeg, 2000);
      expect(updatedScreen?.last_screenshot_at).toBe(2000);
      expect(updatedScreen?.last_screenshot).toBeUndefined();
      const readBack = repo.readScreenScreenshotDataUrl('scr-1');
      expect(readBack).toMatch(/^data:image\/jpeg;base64,/);

      // 6. Devices
      repo.saveDevice({
        id: 'dev-1',
        public_key: { kty: 'EC', crv: 'P-256' },
        token_hash: 'sha256-tok',
        platform: 'linux-x86_64',
        mode: 'web',
        version: '1.0.0',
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
        created_at: 1000
      });
      expect(repo.getDeviceById('dev-1')?.token_hash).toBe('sha256-tok');
      expect(repo.listDevices().some((d) => d.id === 'dev-1')).toBe(true);

      // 7. Pairings
      repo.savePairing({
        id: 'pair-1',
        code: 'ABCD12',
        qr_token: 'qr-1',
        poll_token: 'poll-1',
        device_id: 'dev-1',
        expires_at: Date.now() + 60_000,
        used: false
      });
      expect(repo.getPairingByCode('abcd12')?.id).toBe('pair-1');
      expect(repo.getPairingByQrToken('qr-1')?.id).toBe('pair-1');
      expect(repo.getPairingByPollToken('poll-1')?.id).toBe('pair-1');
      expect(repo.getPairingByDeviceId('dev-1')?.id).toBe('pair-1');
      expect(repo.listPairings().some((p) => p.id === 'pair-1')).toBe(true);

      // 8. Media
      repo.saveMedia({
        id: 'm-1',
        name: 'banner.png',
        type: 'image',
        mime: 'image/png',
        size: 123,
        sha256: 'deadbeef01',
        path: '/tmp/deadbeef01.png',
        meta: {},
        created_at: 1000
      });
      expect(repo.getMediaById('m-1')?.name).toBe('banner.png');
      expect(repo.getMediaById('deadbeef01')?.id).toBe('m-1');
      expect(repo.listMedia().some((m) => m.id === 'm-1')).toBe(true);

      // 9. Nonces
      repo.saveNonce('dev-1', 'n-active', Date.now() + 60_000);
      repo.saveNonce('dev-1', 'n-old', Date.now() - 1000);
      expect(repo.hasNonce('dev-1', 'n-active')).toBe(true);
      expect(repo.hasNonce('dev-1', 'n-old')).toBe(false);
      repo.cleanExpiredNonces();
      expect(repo.hasNonce('dev-1', 'n-active')).toBe(true);

      // 10. Events
      repo.saveEvent({
        id: 'ev-1',
        device_id: 'dev-1',
        kind: 'render_error',
        detail: { reason: 'corrupt' },
        ts: 1500
      });
      expect(repo.listEvents('dev-1')).toHaveLength(1);
      expect(repo.listEvents('dev-other')).toHaveLength(0);

      // 11. Proof of Play
      repo.saveProofOfPlay({
        id: 'pop-1',
        screen_id: 'scr-1',
        item_id: 'it-1',
        started_at: 1500,
        duration_s: 10
      });
      expect(repo.listProofOfPlay('scr-1')).toHaveLength(1);
      expect(repo.listProofOfPlay('scr-other')).toHaveLength(0);

      // 12. Audit
      repo.saveAudit({
        id: 'aud-1',
        user_id: 'u-1',
        action: 'screen.update',
        target_type: 'screen',
        target_id: 'scr-1',
        details: { ok: true },
        ts: 1600
      });
      expect(repo.listAudit().some((a) => a.id === 'aud-1')).toBe(true);

      // 13. Signing Keys
      repo.saveSigningKey({
        kid: 'kid-1',
        public_pem: '---PEM---',
        jwk: { kty: 'EC', crv: 'P-256' },
        status: 'active',
        created_at: 1000
      });
      expect(repo.getSigningKey('kid-1')?.status).toBe('active');
      expect(repo.listSigningKeys().some((k) => k.kid === 'kid-1')).toBe(true);

      // 14. Pending Commands
      repo.savePendingCommand({
        id: 'cmd-1',
        screen_id: 'scr-1',
        device_id: 'dev-1',
        payload: { t: 'cmd.reload' },
        created_at: 1700
      });
      expect(repo.getPendingCommandsForDevice('dev-1')).toHaveLength(1);
      repo.markCommandDelivered('cmd-1');
      expect(repo.getPendingCommandsForDevice('dev-1')).toHaveLength(0);

      // Cascade delete checks
      repo.deletePlaylist('pl-1');
      expect(repo.getPlaylistById('pl-1')).toBeUndefined();
      expect(repo.getGroupById('g-1')?.playlist_id).toBeNull();
      expect(repo.getScreenById('scr-1')?.playlist_id).toBeNull();

      repo.deleteGroup('g-1');
      expect(repo.getGroupById('g-1')).toBeUndefined();
      expect(repo.getScreenById('scr-1')?.group_id).toBeNull();

      repo.deleteMedia('m-1');
      expect(repo.getMediaById('m-1')).toBeUndefined();
      repo.deleteScreen('scr-1');
      expect(repo.getScreenById('scr-1')).toBeUndefined();
      repo.deleteUser('u-1');
      expect(repo.getUserById('u-1')).toBeUndefined();

      // Flush & close
      repo.flush();
      repo.close();
      expect(repo.isHealthy()).toBe(false);
    });
  });
}

runRepositoryContractSuite('JsonRepository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signage-repo-contract-'));
  const repo = new JsonRepository(dir, { debounceMs: 50 });
  return {
    repo,
    cleanup: () => {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
});

describe('S1-1 — Arsitektur & Injeksi Antarmuka Repository', () => {
  it('menjaga Database sebagai alias kompatibilitas mundur dari JsonRepository', () => {
    expect(Database).toBe(JsonRepository);
  });

  it('tidak memiliki import langsung Database konkret di app.ts maupun seluruh service/middleware', () => {
    const tsFiles = collectTsFiles(SRC_ROOT);
    const violations: string[] = [];

    for (const file of tsFiles) {
      if (file.endsWith('/db/database.ts')) continue;
      const content = readFileSync(file, 'utf8');
      if (/from\s+['"][^'"]*\/db\/database(?:\.js)?['"]/.test(content)) {
        violations.push(`${file}: mengimpor db/database.js`);
      }
      if (/\bnew\s+Database\s*\(/.test(content)) {
        violations.push(`${file}: menginstansiasi new Database()`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('mendukung injeksi Repository pada buildApp(config, { repository })', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-repo-inject-'));
    const injectedRepo = new JsonRepository(dir, { debounceMs: 50 });
    try {
      const config = loadConfig({
        PORT: '0',
        STORAGE_DIR: dir,
        COOKIE_SECRET: 's1-1-test-cookie-secret-minimum-32-chars'
      });
      const app = buildApp(config, { repository: injectedRepo });
      await app.ready();

      expect((app as any).db).toBe(injectedRepo);
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
      expect(res.json().database).toBe('connected');

      (app as any).realtimeService.close();
      await app.close();
    } finally {
      injectedRepo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
