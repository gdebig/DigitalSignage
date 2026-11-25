import { hashSha256Hex } from '@signage/protocol';
export class ManifestService {
    db;
    keyService;
    manifestCache = new Map();
    constructor(db, keyService) {
        this.db = db;
        this.keyService = keyService;
    }
    buildManifestForScreen(screen) {
        const rootItemId = screen.root_item_id || 'root-playlist';
        const items = {};
        const assets = {};
        const childrenIds = [];
        // 1. Resolve assigned playlist: Screen override > Group playlist > Fallback (all media)
        let assignedPlaylist = screen.playlist_id ? this.db.getPlaylistById(screen.playlist_id) : undefined;
        if (!assignedPlaylist && screen.group_id) {
            const group = this.db.getGroupById(screen.group_id);
            if (group?.playlist_id) {
                assignedPlaylist = this.db.getPlaylistById(group.playlist_id);
            }
        }
        if (assignedPlaylist && assignedPlaylist.items.length > 0) {
            for (let i = 0; i < assignedPlaylist.items.length; i++) {
                const itemConfig = assignedPlaylist.items[i];
                const m = this.db.getMediaById(itemConfig.media_id);
                if (m) {
                    const itemId = `item-${m.id}-${i}`;
                    childrenIds.push(itemId);
                    items[itemId] = {
                        id: itemId,
                        type: m.type === 'video' ? 'video' : 'image',
                        priority: itemConfig.priority || 0,
                        duration: itemConfig.duration || (m.type === 'video' ? 30 : 10),
                        asset_id: m.sha256
                    };
                    const assetObj = {
                        url: `/api/v1/player/assets/${m.id}`,
                        size: m.size,
                        sha256: m.sha256,
                        mime: m.mime
                    };
                    assets[m.sha256] = assetObj;
                    assets[m.id] = assetObj;
                }
            }
        }
        else {
            // Fallback: include all uploaded media items
            const allMedia = this.db.listMedia();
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
                const assetObj = {
                    url: `/api/v1/player/assets/${m.id}`,
                    size: m.size,
                    sha256: m.sha256,
                    mime: m.mime
                };
                assets[m.sha256] = assetObj;
                assets[m.id] = assetObj;
            }
        }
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
        const unsignedManifest = {
            version: `v-${Date.now()}`,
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
            keys: [this.keyService.getKeyInfo()]
        };
        // Calculate version hash from contents
        const contentHash = hashSha256Hex(JSON.stringify(unsignedManifest));
        unsignedManifest.version = contentHash.slice(0, 16);
        const signedManifest = this.keyService.signManifest(unsignedManifest);
        const etag = `W/"${signedManifest.version}"`;
        this.manifestCache.set(screen.id, { manifest: signedManifest, etag });
        return signedManifest;
    }
    getManifestForScreen(screenId) {
        const cached = this.manifestCache.get(screenId);
        if (cached)
            return cached;
        const screen = this.db.getScreenById(screenId);
        if (!screen) {
            throw new Error(`Screen ${screenId} not found`);
        }
        return { manifest: this.buildManifestForScreen(screen), etag: this.manifestCache.get(screenId).etag };
    }
    invalidateManifest(screenId) {
        const screen = this.db.getScreenById(screenId);
        if (!screen) {
            throw new Error(`Screen ${screenId} not found`);
        }
        return this.buildManifestForScreen(screen);
    }
}
//# sourceMappingURL=service.js.map