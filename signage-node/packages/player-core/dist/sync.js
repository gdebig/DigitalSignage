import { DOWNLOAD_PARALLEL_DEFAULT, hashSha256HexAsync } from '@signage/protocol';
export class SyncEngine {
    net;
    storage;
    signer;
    telemetry;
    serverUrl;
    events;
    activeManifest = null;
    currentEtag = null;
    downloading = false;
    constructor(net, storage, signer, telemetry, serverUrl, events = {}) {
        this.net = net;
        this.storage = storage;
        this.signer = signer;
        this.telemetry = telemetry;
        this.serverUrl = serverUrl;
        this.events = events;
    }
    async init() {
        // Load last valid manifest from local storage (offline-first requirement)
        const saved = await this.storage.getItem('active_manifest');
        if (saved) {
            try {
                const manifest = JSON.parse(saved);
                if (this.signer.verifyServerManifest(manifest)) {
                    this.activeManifest = manifest;
                    this.currentEtag = `W/"${manifest.version}"`;
                    this.events.onManifestActivated?.(manifest);
                }
            }
            catch { }
        }
    }
    getActiveManifest() {
        return this.activeManifest;
    }
    async syncManifest() {
        if (this.downloading)
            return false;
        this.downloading = true;
        try {
            const path = '/api/v1/player/manifest';
            const headers = await this.signer.buildSignedRestHeaders('GET', path);
            // Only send If-None-Match if we currently have all assets stored locally
            let allAssetsPresent = true;
            if (this.activeManifest?.assets) {
                for (const asset of Object.values(this.activeManifest.assets)) {
                    const has = await this.storage.hasAsset(asset.sha256);
                    if (!has) {
                        allAssetsPresent = false;
                        break;
                    }
                }
            }
            if (this.currentEtag && allAssetsPresent) {
                headers['If-None-Match'] = this.currentEtag;
            }
            const res = await this.net.fetch(`${this.serverUrl}${path}`, {
                method: 'GET',
                headers
            });
            if (res.status === 304) {
                // Even on 304, ensure all assets are present in local storage
                if (this.activeManifest) {
                    await this.ensureAssetsDownloaded(this.activeManifest);
                }
                this.downloading = false;
                return true;
            }
            if (res.status === 401 || res.status === 404) {
                let errMsg = `HTTP ${res.status}`;
                try {
                    const body = await res.json();
                    if (body.error)
                        errMsg = body.error;
                }
                catch { }
                this.events.onDeviceUnpaired?.(errMsg);
                throw new Error(`Device authentication/pairing failed: ${errMsg}`);
            }
            if (res.status !== 200) {
                throw new Error(`Failed to fetch manifest: HTTP ${res.status}`);
            }
            const manifest = await res.json();
            // 1. Verify Manifest ES256 Signature
            const valid = this.signer.verifyServerManifest(manifest);
            if (!valid) {
                await this.telemetry.recordEvent('manifest_reject', {
                    version: manifest.version,
                    reason: 'invalid_signature'
                });
                throw new Error('Manifest signature verification failed; discarded');
            }
            // 2. Diff Assets and Download Missing
            await this.ensureAssetsDownloaded(manifest);
            // 3. Atomic Activation: Activate only when all assets are complete and verified
            this.activeManifest = manifest;
            this.currentEtag = res.headers['etag'] || `W/"${manifest.version}"`;
            await this.storage.setItem('active_manifest', JSON.stringify(manifest));
            this.events.onManifestActivated?.(manifest);
            // 4. Run GC on unreferenced assets
            await this.runAssetGarbageCollection(manifest);
            this.downloading = false;
            return true;
        }
        catch (err) {
            console.warn('SyncManifest encountered issue:', err.message);
            this.downloading = false;
            this.events.onSyncError?.(err);
            return false;
        }
    }
    async ensureAssetsDownloaded(manifest) {
        if (!manifest.assets)
            return;
        const uniqueAssets = new Map();
        for (const asset of Object.values(manifest.assets)) {
            if (asset.sha256 && !uniqueAssets.has(asset.sha256)) {
                uniqueAssets.set(asset.sha256, asset);
            }
        }
        const assetsToDownload = [];
        for (const asset of uniqueAssets.values()) {
            const has = await this.storage.hasAsset(asset.sha256);
            if (!has) {
                assetsToDownload.push(asset);
            }
        }
        const parallelLimit = manifest.policy?.download_parallel || DOWNLOAD_PARALLEL_DEFAULT;
        for (let i = 0; i < assetsToDownload.length; i += parallelLimit) {
            const batch = assetsToDownload.slice(i, i + parallelLimit);
            await Promise.all(batch.map((asset) => this.downloadAsset(asset)));
        }
    }
    async downloadAsset(asset) {
        const url = asset.url.startsWith('http') ? asset.url : `${this.serverUrl}${asset.url}`;
        const path = asset.url.startsWith('http') ? new URL(asset.url).pathname : asset.url;
        const headers = await this.signer.buildSignedRestHeaders('GET', path);
        const res = await this.net.fetch(url, {
            method: 'GET',
            headers
        });
        if (res.status !== 200 && res.status !== 206) {
            await this.telemetry.recordEvent('asset_fail', { url: asset.url, sha256: asset.sha256 });
            throw new Error(`Asset download failed: HTTP ${res.status}`);
        }
        const buffer = new Uint8Array(await res.arrayBuffer());
        const downloadedSha256 = await hashSha256HexAsync(buffer);
        if (downloadedSha256 !== asset.sha256) {
            await this.telemetry.recordEvent('asset_fail', {
                url: asset.url,
                expected: asset.sha256,
                actual: downloadedSha256
            });
            throw new Error(`Asset SHA-256 integrity mismatch for ${asset.url}`);
        }
        await this.storage.saveAsset(asset.sha256, buffer, asset.mime);
    }
    async runAssetGarbageCollection(activeManifest) {
        const referencedSha256s = new Set(Object.values(activeManifest.assets).map((a) => a.sha256));
        const allStoredAssets = await this.storage.listAssets();
        for (const sha of allStoredAssets) {
            if (!referencedSha256s.has(sha)) {
                // In full production, respect 24h grace period metadata
                await this.storage.deleteAsset(sha);
            }
        }
    }
}
//# sourceMappingURL=sync.js.map