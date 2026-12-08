import { describe, it, expect, afterEach } from 'vitest';
import type { Repository } from '../../src/db/repository.js';

/**
 * Suite uji kontrak Repository (dijalankan identik pada JsonRepository dan PgRepository).
 */
export function runRepositoryContractSuite(
  label: string,
  factory: () =>
    | { repo: Repository; cleanup: () => void | Promise<void> }
    | Promise<{ repo: Repository; cleanup: () => void | Promise<void> }>
) {
  describe(`Repository Contract Suite — ${label}`, () => {
    const cleanups: Array<() => void | Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!();
      }
    });

    it('mendukung seluruh 14 domain CRUD, screenshot, healthz, dan lifecycle close', async () => {
      const { repo, cleanup } = await factory();
      cleanups.push(cleanup);

      expect(await repo.isHealthy()).toBe(true);

      // 1. Users
      await repo.saveUser({
        id: 'u-1',
        username: 'alice',
        password_hash: 'hash-alice',
        role: 'contributor',
        totp_enabled: false,
        created_at: 1000
      });
      expect((await repo.getUserById('u-1'))?.username).toBe('alice');
      expect((await repo.getUserByUsername('alice'))?.id).toBe('u-1');
      expect((await repo.listUsers()).some((u) => u.id === 'u-1')).toBe(true);

      // 2. Sessions (termasuk kedaluwarsa otomatis)
      await repo.createSession({
        id: 'sess-valid',
        user_id: 'u-1',
        csrf_token: 'csrf-1',
        expires_at: Date.now() + 60_000
      });
      await repo.createSession({
        id: 'sess-expired',
        user_id: 'u-1',
        csrf_token: 'csrf-2',
        expires_at: Date.now() - 1000
      });
      expect((await repo.getSession('sess-valid'))?.csrf_token).toBe('csrf-1');
      expect(await repo.getSession('sess-expired')).toBeUndefined();
      await repo.deleteSession('sess-valid');
      expect(await repo.getSession('sess-valid')).toBeUndefined();

      // 3. Groups
      await repo.saveGroup({
        id: 'g-1',
        name: 'Floor 2',
        playlist_id: 'pl-1',
        created_at: 1000
      });
      expect((await repo.getGroupById('g-1'))?.name).toBe('Floor 2');
      expect((await repo.listGroups()).some((g) => g.id === 'g-1')).toBe(true);

      // 4. Playlists
      await repo.savePlaylist({
        id: 'pl-1',
        name: 'Promo Pagi',
        items: [{ id: 'it-1', media_id: 'm-1', duration: 10 }],
        created_at: 1000,
        updated_at: 1000
      });
      expect((await repo.getPlaylistById('pl-1'))?.name).toBe('Promo Pagi');
      expect((await repo.listPlaylists()).some((p) => p.id === 'pl-1')).toBe(true);

      // 5. Screens + Screenshot
      await repo.saveScreen({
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
      expect((await repo.getScreenById('scr-1'))?.name).toBe('Lobby TV');
      expect((await repo.getScreenByDeviceId('dev-1'))?.id).toBe('scr-1');
      expect((await repo.listScreens()).some((s) => s.id === 'scr-1')).toBe(true);

      const tinyJpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
      const updatedScreen = await repo.saveScreenScreenshot('scr-1', tinyJpeg, 2000);
      expect(updatedScreen?.last_screenshot_at).toBe(2000);
      expect(updatedScreen?.last_screenshot).toBeUndefined();
      const readBack = await repo.readScreenScreenshotDataUrl('scr-1');
      expect(readBack).toMatch(/^data:image\/jpeg;base64,/);

      // 6. Devices
      await repo.saveDevice({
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
      expect((await repo.getDeviceById('dev-1'))?.token_hash).toBe('sha256-tok');
      expect((await repo.listDevices()).some((d) => d.id === 'dev-1')).toBe(true);

      // 7. Pairings
      await repo.savePairing({
        id: 'pair-1',
        code: 'ABCD12',
        qr_token: 'qr-1',
        poll_token: 'poll-1',
        device_id: 'dev-1',
        expires_at: Date.now() + 60_000,
        used: false
      });
      expect((await repo.getPairingByCode('abcd12'))?.id).toBe('pair-1');
      expect((await repo.getPairingByQrToken('qr-1'))?.id).toBe('pair-1');
      expect((await repo.getPairingByPollToken('poll-1'))?.id).toBe('pair-1');
      expect((await repo.getPairingByDeviceId('dev-1'))?.id).toBe('pair-1');
      expect((await repo.listPairings()).some((p) => p.id === 'pair-1')).toBe(true);

      // 8. Media
      await repo.saveMedia({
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
      expect((await repo.getMediaById('m-1'))?.name).toBe('banner.png');
      expect((await repo.getMediaById('deadbeef01'))?.id).toBe('m-1');
      expect((await repo.listMedia()).some((m) => m.id === 'm-1')).toBe(true);

      // 9. Nonces
      await repo.saveNonce('dev-1', 'n-active', Date.now() + 60_000);
      await repo.saveNonce('dev-1', 'n-old', Date.now() - 1000);
      expect(await repo.hasNonce('dev-1', 'n-active')).toBe(true);
      expect(await repo.hasNonce('dev-1', 'n-old')).toBe(false);
      await repo.cleanExpiredNonces();
      expect(await repo.hasNonce('dev-1', 'n-active')).toBe(true);

      // 10. Events
      await repo.saveEvent({
        id: 'ev-1',
        device_id: 'dev-1',
        kind: 'render_error',
        detail: { reason: 'corrupt' },
        ts: 1500
      });
      expect(await repo.listEvents('dev-1')).toHaveLength(1);
      expect(await repo.listEvents('dev-other')).toHaveLength(0);

      // 11. Proof of Play
      await repo.saveProofOfPlay({
        id: 'pop-1',
        screen_id: 'scr-1',
        item_id: 'it-1',
        started_at: 1500,
        duration_s: 10
      });
      expect(await repo.listProofOfPlay('scr-1')).toHaveLength(1);
      expect(await repo.listProofOfPlay('scr-other')).toHaveLength(0);

      // 12. Audit
      await repo.saveAudit({
        id: 'aud-1',
        user_id: 'u-1',
        action: 'screen.update',
        target_type: 'screen',
        target_id: 'scr-1',
        details: { ok: true },
        ts: 1600
      });
      expect((await repo.listAudit()).some((a) => a.id === 'aud-1')).toBe(true);

      // 13. Signing Keys
      await repo.saveSigningKey({
        kid: 'kid-1',
        public_pem: '---PEM---',
        jwk: { kty: 'EC', crv: 'P-256' },
        status: 'active',
        created_at: 1000
      });
      expect((await repo.getSigningKey('kid-1'))?.status).toBe('active');
      expect((await repo.listSigningKeys()).some((k) => k.kid === 'kid-1')).toBe(true);

      // 14. Pending Commands
      await repo.savePendingCommand({
        id: 'cmd-1',
        screen_id: 'scr-1',
        device_id: 'dev-1',
        payload: { t: 'cmd.reload' },
        created_at: 1700
      });
      expect(await repo.getPendingCommandsForDevice('dev-1')).toHaveLength(1);
      await repo.markCommandDelivered('cmd-1');
      expect(await repo.getPendingCommandsForDevice('dev-1')).toHaveLength(0);

      // Cascade delete checks
      await repo.deletePlaylist('pl-1');
      expect(await repo.getPlaylistById('pl-1')).toBeUndefined();
      expect((await repo.getGroupById('g-1'))?.playlist_id).toBeNull();
      expect((await repo.getScreenById('scr-1'))?.playlist_id).toBeNull();

      await repo.deleteGroup('g-1');
      expect(await repo.getGroupById('g-1')).toBeUndefined();
      expect((await repo.getScreenById('scr-1'))?.group_id).toBeNull();

      await repo.deleteMedia('m-1');
      expect(await repo.getMediaById('m-1')).toBeUndefined();
      await repo.deleteScreen('scr-1');
      expect(await repo.getScreenById('scr-1')).toBeUndefined();
      await repo.deleteUser('u-1');
      expect(await repo.getUserById('u-1')).toBeUndefined();

      // Flush & close
      await repo.flush();
      await repo.close();
      expect(await repo.isHealthy()).toBe(false);
    });
  });
}
