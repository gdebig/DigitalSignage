import { hashSha256Hex, type Manifest, type ManifestItem, type ManifestAsset } from '@signage/protocol';
import { thenMaybe, type MaybePromise, type Repository } from '../db/repository.js';
import type { KeyService } from '../keys/service.js';
import type { MediaItem, Playlist, Screen } from '../db/types.js';

export interface ManifestServiceOptions {
  /** S2-1: Cadangan "semua media" saat layar tanpa playlist; default `false`. */
  fallbackAllMedia?: boolean;
}

export class ManifestService {
  private manifestCache = new Map<string, { manifest: Manifest; etag: string }>();
  private readonly fallbackAllMedia: boolean;

  constructor(
    private db: Repository,
    private keyService: KeyService,
    options: ManifestServiceOptions = {}
  ) {
    this.fallbackAllMedia = options.fallbackAllMedia === true;
  }

  private finalizeManifest(
    screen: Screen,
    rootItemId: string,
    items: Record<string, ManifestItem>,
    assets: Record<string, ManifestAsset>,
    childrenIds: string[]
  ): Manifest {
    items[rootItemId] = {
      id: rootItemId,
      type: 'playlist',
      priority: 0,
      children: childrenIds
    };

    const policy = screen.policy || {
      domain_allowlist: ['*'],
      heartbeat_s: 30,
      download_parallel: 2,
      download_window: null,
      volume: 80,
      free_space_min: '10%'
    };

    const pinVerifier = screen.pin_verifier || {
      alg: 'pbkdf2-sha256',
      iter: 600000,
      salt: 'default-salt',
      hash: 'default-hash'
    };

    const contentPayload = {
      version: 'v-content',
      screen_id: screen.id,
      screen: {
        name: screen.name,
        orientation: screen.orientation,
        timezone: screen.timezone
      },
      root: rootItemId,
      items,
      assets,
      pin_verifier: pinVerifier,
      policy,
      keys: this.keyService.getPublishedKeys()
    };

    const contentHash = hashSha256Hex(JSON.stringify(contentPayload));
    const nextSerial = (typeof screen.manifest_serial === 'number' && Number.isFinite(screen.manifest_serial)
      ? screen.manifest_serial
      : 0) + 1;
    screen.manifest_serial = nextSerial;

    const unsignedManifest: Omit<Manifest, 'sig'> = {
      ...contentPayload,
      version: contentHash.slice(0, 16),
      screen_id: screen.id,
      serial: nextSerial,
      issued_at: Date.now()
    };

    const signedManifest = this.keyService.signManifest(unsignedManifest);
    const etag = `W/"${signedManifest.version}-${nextSerial}"`;

    this.manifestCache.set(screen.id, { manifest: signedManifest, etag });
    void Promise.resolve(this.db.saveScreen(screen)).catch(() => {});
    return signedManifest;
  }

  private resolveAssignedPlaylist(screen: Screen): MaybePromise<Playlist | undefined> {
    const direct = screen.playlist_id ? this.db.getPlaylistById(screen.playlist_id) : undefined;
    return thenMaybe(direct, (assigned) => {
      if (assigned || !screen.group_id) return assigned;
      return thenMaybe(this.db.getGroupById(screen.group_id), (group) =>
        group?.playlist_id ? this.db.getPlaylistById(group.playlist_id) : undefined
      );
    });
  }

  buildManifestForScreen(screen: Screen): MaybePromise<Manifest> {
    const rootItemId = screen.root_item_id || 'root-playlist';

    return thenMaybe(this.resolveAssignedPlaylist(screen), (assignedPlaylist) => {
      const items: Record<string, ManifestItem> = {};
      const assets: Record<string, ManifestAsset> = {};
      const childrenIds: string[] = [];

      if (assignedPlaylist && assignedPlaylist.items.length > 0) {
        const resolveNext = (idx: number): MaybePromise<Manifest> => {
          if (idx >= assignedPlaylist.items.length) {
            return this.finalizeManifest(screen, rootItemId, items, assets, childrenIds);
          }
          const itemConfig = assignedPlaylist.items[idx];
          return thenMaybe(this.db.getMediaById(itemConfig.media_id), (m: MediaItem | undefined) => {
            if (m) {
              const itemId = `item-${m.id}-${idx}`;
              childrenIds.push(itemId);
              const manifestItem: ManifestItem = {
                id: itemId,
                type: m.type === 'video' ? 'video' : 'image',
                priority: itemConfig.priority || 0,
                duration: itemConfig.duration || (m.type === 'video' ? 30 : 10),
                asset_id: m.sha256
              };
              if (itemConfig.schedule && typeof itemConfig.schedule === 'object') {
                const sched: NonNullable<ManifestItem['schedule']> = {};
                if (itemConfig.schedule.rrule) sched.rrule = itemConfig.schedule.rrule;
                if (itemConfig.schedule.start) sched.start = itemConfig.schedule.start;
                if (itemConfig.schedule.end) sched.end = itemConfig.schedule.end;
                if (Object.keys(sched).length > 0) {
                  manifestItem.schedule = sched;
                }
              }
              if (itemConfig.valid_from) {
                manifestItem.valid_from = itemConfig.valid_from;
              }
              if (itemConfig.valid_to) {
                manifestItem.valid_to = itemConfig.valid_to;
              }
              items[itemId] = manifestItem;
              const assetObj: ManifestAsset = {
                url: `/api/v1/player/assets/${m.id}`,
                size: m.size,
                sha256: m.sha256,
                mime: m.mime
              };
              assets[m.sha256] = assetObj;
              assets[m.id] = assetObj;
            }
            return resolveNext(idx + 1);
          });
        };
        return resolveNext(0);
      }

      // S2-1: Secara default (fallbackAllMedia=false), layar tanpa playlist menghasilkan children: []
      if (!this.fallbackAllMedia) {
        return this.finalizeManifest(screen, rootItemId, items, assets, childrenIds);
      }

      return thenMaybe(this.db.listMedia(), (allMedia) => {
        for (const m of allMedia) {
          const itemId = `item-${m.id}`;
          childrenIds.push(itemId);
          items[itemId] = {
            id: itemId,
            type: m.type === 'video' ? 'video' : 'image',
            priority: 0,
            duration: m.type === 'video' ? 30 : 10,
            asset_id: m.sha256
          };
          const assetObj: ManifestAsset = {
            url: `/api/v1/player/assets/${m.id}`,
            size: m.size,
            sha256: m.sha256,
            mime: m.mime
          };
          assets[m.sha256] = assetObj;
          assets[m.id] = assetObj;
        }
        return this.finalizeManifest(screen, rootItemId, items, assets, childrenIds);
      });
    });
  }

  async getManifestForScreen(screenId: string): Promise<{ manifest: Manifest; etag: string }> {
    const cached = this.manifestCache.get(screenId);
    if (cached) return cached;

    const screen = await this.db.getScreenById(screenId);
    if (!screen) {
      throw new Error(`Screen ${screenId} not found`);
    }

    const manifest = await this.buildManifestForScreen(screen);
    return { manifest, etag: this.manifestCache.get(screenId)!.etag };
  }

  async invalidateManifest(screenId: string): Promise<Manifest> {
    const screen = await this.db.getScreenById(screenId);
    if (!screen) {
      throw new Error(`Screen ${screenId} not found`);
    }
    return await this.buildManifestForScreen(screen);
  }
}
