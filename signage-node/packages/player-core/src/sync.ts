import {
  DOWNLOAD_PARALLEL_DEFAULT,
  ASSET_GC_GRACE_PERIOD_HOURS,
  hashSha256Hex,
  hashSha256HexAsync,
  type AuthErrorCode,
  type Manifest,
  type ManifestAsset
} from '@signage/protocol';
import type { NetAdapter, StorageAdapter } from './adapters.js';
import { classifyAuthFailure, type AuthStatus } from './auth-failure.js';
import type { ClockManager } from './clock.js';
import { parseRetryAfterMs } from './connection.js';
import type { SignerManager } from './signer.js';
import type { TelemetryManager } from './telemetry.js';

export const IDENTITY_UNKNOWN_RETRY_INTERVAL_MS = 60_000; // 60 detik (Kontrak §10.3)
export const IDENTITY_UNKNOWN_MAX_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 jam (Kontrak §10.3)
export const DOWNLOAD_CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB per potongan Range (N1-3)
export const DEFAULT_CHUNK_MAX_RETRIES = 3;
export const DEFAULT_CHUNK_RETRY_BASE_MS = 500;
export const DEFAULT_ASSET_MAX_ATTEMPTS = 3;
const GC_UNREFERENCED_STORAGE_KEY = 'asset_gc_unreferenced';
const ACTIVE_MANIFEST_STORAGE_KEY = 'active_manifest';
const PREV_MANIFEST_STORAGE_KEY = 'active_manifest_prev';

export interface SyncEngineOptions {
  chunkSizeBytes?: number;
  chunkMaxRetries?: number;
  chunkRetryBaseMs?: number;
  assetMaxAttempts?: number;
  gcGracePeriodMs?: number;
}

export interface AuthStatusDetail {
  code: AuthErrorCode | null;
  reason: string;
}

export interface SyncEvents {
  onManifestActivated?: (manifest: Manifest) => void;
  onSyncError?: (error: Error) => void;
  onAuthStatusChange?: (status: AuthStatus, detail: AuthStatusDetail) => void;
  onRetryAfter?: (delayMs: number) => void;
  /** @deprecated Dipertahankan non-destruktif; gunakan onAuthStatusChange (N0-3). */
  onDeviceUnpaired?: (reason: string) => void;
}

export class SyncEngine {
  private activeManifest: Manifest | null = null;
  private persistedSignedManifest: Manifest | null = null;
  private currentEtag: string | null = null;
  private downloading = false;
  private authStatus: AuthStatus = 'OK';
  private identityUnknownRecorded = false;
  private identityRevokedRecorded = false;
  private consecutiveInvalidTokenCount = 0;
  private unknownRetryTimer: ReturnType<typeof setInterval> | null = null;
  private unknownStartedAt: number | null = null;
  private retryAfterUntilMs = 0;

  private readonly chunkSizeBytes: number;
  private readonly chunkMaxRetries: number;
  private readonly chunkRetryBaseMs: number;
  private readonly assetMaxAttempts: number;
  private readonly gcGracePeriodMs: number;

  constructor(
    private net: NetAdapter,
    private storage: StorageAdapter,
    private signer: SignerManager,
    private telemetry: TelemetryManager,
    private serverUrl: string,
    private events: SyncEvents = {},
    private clock?: ClockManager,
    options: SyncEngineOptions = {}
  ) {
    this.chunkSizeBytes = options.chunkSizeBytes ?? DOWNLOAD_CHUNK_SIZE_BYTES;
    this.chunkMaxRetries = options.chunkMaxRetries ?? DEFAULT_CHUNK_MAX_RETRIES;
    this.chunkRetryBaseMs = options.chunkRetryBaseMs ?? DEFAULT_CHUNK_RETRY_BASE_MS;
    this.assetMaxAttempts = Math.max(1, options.assetMaxAttempts ?? DEFAULT_ASSET_MAX_ATTEMPTS);
    this.gcGracePeriodMs = options.gcGracePeriodMs ?? ASSET_GC_GRACE_PERIOD_HOURS * 3600 * 1000;
  }

  private parseAndVerifyManifest(raw: string | null): Manifest | null {
    if (!raw) return null;
    try {
      const manifest: Manifest = JSON.parse(raw);
      if (this.signer.verifyServerManifest(manifest)) {
        return manifest;
      }
    } catch {
      // korup atau tidak valid
    }
    return null;
  }

  async init() {
    // N1-4: Muat active_manifest; bila rusak/korup/tanda tangan gagal -> rollback otomatis ke active_manifest_prev
    const activeRaw = await this.storage.getItem(ACTIVE_MANIFEST_STORAGE_KEY);
    const active = this.parseAndVerifyManifest(activeRaw);
    if (active) {
      this.persistedSignedManifest = active;
      this.activeManifest = active;
      this.currentEtag = `W/"${active.version}"`;
      this.events.onManifestActivated?.(active);
      return;
    }

    const prevRaw = await this.storage.getItem(PREV_MANIFEST_STORAGE_KEY);
    const prev = this.parseAndVerifyManifest(prevRaw);
    if (prev) {
      await this.storage.setItem(ACTIVE_MANIFEST_STORAGE_KEY, JSON.stringify(prev));
      this.persistedSignedManifest = prev;
      this.activeManifest = prev;
      this.currentEtag = `W/"${prev.version}"`;
      this.events.onManifestActivated?.(prev);
    }
  }

  async rollbackToPreviousManifest(): Promise<boolean> {
    const prevRaw = await this.storage.getItem(PREV_MANIFEST_STORAGE_KEY);
    const prev = this.parseAndVerifyManifest(prevRaw);
    if (!prev) return false;

    await this.storage.setItem(ACTIVE_MANIFEST_STORAGE_KEY, JSON.stringify(prev));
    this.persistedSignedManifest = prev;
    this.activeManifest = prev;
    this.currentEtag = `W/"${prev.version}"`;
    this.events.onManifestActivated?.(prev);
    return true;
  }

  getActiveManifest(): Manifest | null {
    return this.activeManifest;
  }

  getAuthStatus(): AuthStatus {
    return this.authStatus;
  }

  stop() {
    this.stopUnknownRetryTimer();
  }

  private stopUnknownRetryTimer() {
    if (this.unknownRetryTimer !== null) {
      clearInterval(this.unknownRetryTimer);
      this.unknownRetryTimer = null;
    }
  }

  private scheduleUnknownRetry() {
    if (this.unknownStartedAt === null) {
      this.unknownStartedAt = Date.now();
    }
    if (this.unknownRetryTimer !== null) return;
    this.unknownRetryTimer = setInterval(() => {
      if (this.authStatus !== 'IDENTITY_UNKNOWN') {
        this.stopUnknownRetryTimer();
        return;
      }
      if (this.unknownStartedAt !== null && Date.now() - this.unknownStartedAt >= IDENTITY_UNKNOWN_MAX_WINDOW_MS) {
        this.stopUnknownRetryTimer();
        return;
      }
      this.syncManifest().catch(() => {});
    }, IDENTITY_UNKNOWN_RETRY_INTERVAL_MS);
    if (typeof (this.unknownRetryTimer as any)?.unref === 'function') {
      (this.unknownRetryTimer as any).unref();
    }
  }

  private markAuthRecovered() {
    this.consecutiveInvalidTokenCount = 0;
    this.unknownStartedAt = null;
    this.stopUnknownRetryTimer();
    if (this.authStatus !== 'OK') {
      this.authStatus = 'OK';
      this.identityUnknownRecorded = false;
      this.identityRevokedRecorded = false;
      this.events.onAuthStatusChange?.('OK', { code: null, reason: 'recovered' });
    }
  }

  async handleRevoked(reason = 'device_revoked', code: AuthErrorCode | null = 'device_revoked') {
    this.stopUnknownRetryTimer();
    this.authStatus = 'REVOKED';
    this.events.onAuthStatusChange?.('REVOKED', { code, reason });
    if (!this.identityRevokedRecorded) {
      this.identityRevokedRecorded = true;
      await this.telemetry.recordEvent('identity_revoked', { code, reason });
    }
  }

  async syncManifest(isRetry = false): Promise<boolean> {
    if (this.downloading) return false;
    // N0-4: Hormati jeda Retry-After sebelum mengirim permintaan REST berikutnya
    if (Date.now() < this.retryAfterUntilMs) return false;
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

      const reqStartRaw = this.clock ? this.clock.getRawNowMs() : Date.now();
      const res = await this.net.fetch(`${this.serverUrl}${path}`, {
        method: 'GET',
        headers
      });
      const resEndRaw = this.clock ? this.clock.getRawNowMs() : Date.now();

      // N0-2: Sync clock and persist clock_anchor from X-Server-Time header on every sync response
      if (this.clock) {
        const rawServerTime = res.headers?.['x-server-time'] ?? res.headers?.['X-Server-Time'];
        const serverTimeMs = rawServerTime !== undefined ? Number(rawServerTime) : NaN;
        if (Number.isFinite(serverTimeMs) && serverTimeMs > 0) {
          this.clock.updateFromServerTime(serverTimeMs, reqStartRaw, resEndRaw);
          await this.clock.persistAnchor(this.storage);
        }
      }

      if (res.status === 304) {
        this.markAuthRecovered();
        // Even on 304, ensure all assets are present in local storage
        if (this.activeManifest) {
          await this.ensureAssetsDownloaded(this.activeManifest);
        }
        this.downloading = false;
        return true;
      }

      if (res.status === 401 || res.status === 404 || res.status === 409) {
        let body: any = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }

        if (body?.code === 'invalid_token') {
          this.consecutiveInvalidTokenCount += 1;
        } else {
          this.consecutiveInvalidTokenCount = 0;
        }

        const classified = classifyAuthFailure({
          status: res.status,
          body,
          consecutiveInvalidTokenCount: this.consecutiveInvalidTokenCount
        });

        // 1. clock_skew / nonce_reused -> update clock (if clock_skew) and retry ONCE
        if (classified.verdict === 'retry_now') {
          if (classified.code === 'clock_skew' && this.clock && classified.serverTimeMs) {
            this.clock.updateFromServerTime(classified.serverTimeMs, reqStartRaw, resEndRaw);
            await this.clock.persistAnchor(this.storage);
          }
          this.downloading = false;
          if (!isRetry) {
            return this.syncManifest(true);
          }
          // Already retried once -> treat as transient (keep cached playback, preserve identity)
          return false;
        }

        // 2. device_not_found / device_not_paired / 3x invalid_token -> IDENTITY_UNKNOWN
        if (classified.verdict === 'unknown_device') {
          this.authStatus = 'IDENTITY_UNKNOWN';
          this.scheduleUnknownRetry();
          this.events.onAuthStatusChange?.('IDENTITY_UNKNOWN', {
            code: classified.code,
            reason: classified.reason
          });
          if (!this.identityUnknownRecorded) {
            this.identityUnknownRecorded = true;
            await this.telemetry.recordEvent('identity_unknown', {
              code: classified.code,
              reason: classified.reason
            });
          }
          this.downloading = false;
          return false;
        }

        // 3. device_revoked -> REVOKED (stop playback, neutral screen, preserve identity)
        if (classified.verdict === 'revoked') {
          await this.handleRevoked(classified.reason, classified.code);
          this.downloading = false;
          return false;
        }

        // 4. transient (including 401 without code, bad_signature, bad_request_auth, <3 invalid_token)
        console.warn(
          `[signage-node] Sinkronisasi manifest ditolak server (HTTP ${res.status}, code=${body?.code || 'unknown'}): ${body?.error || ''}`
        );
        this.downloading = false;
        return false;
      }

      if (res.status === 429 || res.status === 503) {
        const retryHeader = res.headers?.['retry-after'] ?? res.headers?.['Retry-After'];
        const retryMs = parseRetryAfterMs(retryHeader);
        if (retryMs !== null) {
          this.retryAfterUntilMs = Date.now() + retryMs;
          this.events.onRetryAfter?.(retryMs);
        }
        this.downloading = false;
        return false;
      }

      if (res.status !== 200) {
        throw new Error(`Failed to fetch manifest: HTTP ${res.status}`);
      }

      this.markAuthRecovered();
      const manifest: Manifest = await res.json();

      // 1. Verify Manifest ES256 Signature
      const valid = this.signer.verifyServerManifest(manifest);
      if (!valid) {
        await this.telemetry.recordEvent('manifest_reject', {
          version: manifest.version,
          reason: 'invalid_signature'
        });
        throw new Error('Manifest signature verification failed; discarded');
      }

      // 2. Diff Assets and Download Missing (N1-4: skip item non-kritis gagal 3x, tahan aktivasi bila item kritis gagal;
      //    N1-8: pada first boot saat activeManifest === null, aktifkan item pertama segera setelah asetnya lengkap)
      const isFirstBoot = this.activeManifest === null;
      const manifestToActivate = await this.ensureAssetsDownloaded(manifest, isFirstBoot);

      // 3. Atomic Activation: simpan manifest valid sebelumnya ke active_manifest_prev, lalu tulis active_manifest
      if (
        this.persistedSignedManifest &&
        this.persistedSignedManifest.version !== manifest.version
      ) {
        await this.storage.setItem(
          PREV_MANIFEST_STORAGE_KEY,
          JSON.stringify(this.persistedSignedManifest)
        );
      }

      // Simpan manifest asli bertanda tangan ke disk agar tanda tangan ES256 tetap utuh pada boot ulang
      await this.storage.setItem(ACTIVE_MANIFEST_STORAGE_KEY, JSON.stringify(manifest));
      this.persistedSignedManifest = manifest;
      this.activeManifest = manifestToActivate;
      this.currentEtag = res.headers['etag'] || `W/"${manifest.version}"`;
      const rootNode = manifestToActivate.items?.[manifestToActivate.root];
      const itemCount =
        rootNode?.type === 'playlist' && Array.isArray(rootNode.children) ? rootNode.children.length : rootNode ? 1 : 0;
      if (itemCount === 0) {
        console.warn(
          '[signage-node] Manifest aktif tidak memiliki item playlist (0 item). Pastikan Playlist sudah dibuat dan ditugaskan ke Layar/Kelompok pada CMS.'
        );
      }
      this.events.onManifestActivated?.(manifestToActivate);

      // 4. Run GC on unreferenced assets (hanya sesudah aktivasi penuh + 24 jam, menjaga prevManifest)
      await this.runAssetGarbageCollection(manifest);

      this.downloading = false;
      return true;
    } catch (err: any) {
      console.warn('SyncManifest encountered issue:', err.message);
      this.downloading = false;
      this.events.onSyncError?.(err);
      return false;
    }
  }

  private async downloadAssetWithAttempts(asset: ManifestAsset): Promise<boolean> {
    for (let attempt = 1; attempt <= this.assetMaxAttempts; attempt++) {
      try {
        await this.downloadAsset(asset);
        return true;
      } catch {
        if (attempt < this.assetMaxAttempts) {
          const delayMs = this.chunkRetryBaseMs * Math.pow(2, attempt - 1);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }
    return false;
  }

  private getFirstBootPlayableCandidate(manifest: Manifest): {
    firstItemId: string;
    firstAssetSha: string;
    partialManifest: Manifest;
  } | null {
    const rootItem = manifest.items?.[manifest.root];
    if (!rootItem || rootItem.type !== 'playlist' || !Array.isArray(rootItem.children) || rootItem.children.length < 2) {
      return null;
    }
    const firstItemId = rootItem.children[0];
    const firstItem = manifest.items[firstItemId];
    if (!firstItem || !firstItem.asset_id) return null;
    const firstAsset = manifest.assets?.[firstItem.asset_id];
    if (!firstAsset?.sha256) return null;

    return {
      firstItemId,
      firstAssetSha: firstAsset.sha256,
      partialManifest: {
        ...manifest,
        items: {
          ...manifest.items,
          [manifest.root]: {
            ...rootItem,
            children: [firstItemId]
          }
        }
      }
    };
  }

  private async ensureAssetsDownloaded(manifest: Manifest, allowEarlyFirstItem = false): Promise<Manifest> {
    if (!manifest.assets) return manifest;
    const uniqueAssets = new Map<string, ManifestAsset>();
    for (const asset of Object.values(manifest.assets)) {
      if (asset.sha256 && !uniqueAssets.has(asset.sha256)) {
        uniqueAssets.set(asset.sha256, asset);
      }
    }
    const assetsToDownload: ManifestAsset[] = [];
    for (const asset of uniqueAssets.values()) {
      const has = await this.storage.hasAsset(asset.sha256);
      if (!has) {
        assetsToDownload.push(asset);
      }
    }

    // N1-8: Pada first boot (activeManifest === null), prioritaskan aset item pertama dan tayangkan segera setelah lengkap
    const earlyCandidate = allowEarlyFirstItem ? this.getFirstBootPlayableCandidate(manifest) : null;
    let earlyActivated = false;
    const triggerEarlyActivation = () => {
      if (!earlyCandidate || earlyActivated) return;
      earlyActivated = true;
      this.activeManifest = earlyCandidate.partialManifest;
      this.events.onManifestActivated?.(earlyCandidate.partialManifest);
    };

    if (earlyCandidate) {
      const firstIdx = assetsToDownload.findIndex((a) => a.sha256 === earlyCandidate.firstAssetSha);
      if (firstIdx > 0) {
        const [firstAsset] = assetsToDownload.splice(firstIdx, 1);
        assetsToDownload.unshift(firstAsset);
      } else if (firstIdx === -1 && assetsToDownload.length > 0) {
        // Aset item pertama sudah tersedia di disk sementara aset lain belum -> aktifkan dini segera
        triggerEarlyActivation();
      }
    }

    const failedShas = new Set<string>();
    const parallelLimit = Math.max(
      1,
      manifest.policy?.download_parallel || DOWNLOAD_PARALLEL_DEFAULT
    );
    let nextIdx = 0;
    const workers: Promise<void>[] = [];
    const workerCount = Math.min(parallelLimit, assetsToDownload.length);
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (true) {
            const idx = nextIdx++;
            if (idx >= assetsToDownload.length) return;
            const asset = assetsToDownload[idx];
            const ok = await this.downloadAssetWithAttempts(asset);
            if (!ok) {
              failedShas.add(asset.sha256);
            } else if (
              earlyCandidate &&
              asset.sha256 === earlyCandidate.firstAssetSha &&
              assetsToDownload.length > 1
            ) {
              triggerEarlyActivation();
            }
          }
        })()
      );
    }
    await Promise.all(workers);

    if (failedShas.size === 0) {
      return manifest;
    }

    // Pemetaan aset gagal -> item terdampak
    const failedAssetIds = new Set<string>();
    for (const [assetId, asset] of Object.entries(manifest.assets)) {
      if (failedShas.has(asset.sha256)) {
        failedAssetIds.add(assetId);
      }
    }

    const failedItemIds = new Set<string>();
    for (const item of Object.values(manifest.items || {})) {
      if (item.asset_id && failedAssetIds.has(item.asset_id)) {
        failedItemIds.add(item.id);
        const isCritical =
          Boolean(item.meta?.critical) ||
          item.priority >= 100 ||
          (item.id === manifest.root && item.type !== 'playlist');
        if (isCritical) {
          throw new Error(
            `Critical item "${item.id}" asset failed after ${this.assetMaxAttempts} attempts; holding manifest activation`
          );
        }
      }
    }

    if (failedItemIds.size === 0) {
      throw new Error(`Asset download failed after ${this.assetMaxAttempts} attempts`);
    }

    const clonedItems: Manifest['items'] = {};
    for (const [id, item] of Object.entries(manifest.items || {})) {
      if (item.children && Array.isArray(item.children)) {
        clonedItems[id] = {
          ...item,
          children: item.children.filter((cid) => !failedItemIds.has(cid))
        };
      } else {
        clonedItems[id] = { ...item };
      }
    }

    const rootItem = clonedItems[manifest.root];
    const remainingPlayable = rootItem
      ? rootItem.type === 'playlist'
        ? (rootItem.children || []).length
        : failedItemIds.has(rootItem.id)
          ? 0
          : 1
      : 0;

    if (remainingPlayable === 0) {
      throw new Error(
        `All playable items failed asset download after ${this.assetMaxAttempts} attempts; holding activation`
      );
    }

    for (const skippedId of failedItemIds) {
      const item = manifest.items[skippedId];
      await this.telemetry.recordEvent('entry_skipped', {
        item_id: skippedId,
        asset_id: item?.asset_id ?? null,
        reason: 'asset_download_failed_3x',
        manifest_version: manifest.version
      });
    }

    return {
      ...manifest,
      items: clonedItems
    };
  }

  private async fetchRangeChunkWithRetry(
    url: string,
    path: string,
    start: number,
    end: number
  ): Promise<{ status: number; data: Uint8Array }> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.chunkMaxRetries; attempt++) {
      try {
        const headers = await this.signer.buildSignedRestHeaders('GET', path);
        headers['Range'] = `bytes=${start}-${end}`;
        const res = await this.net.fetch(url, { method: 'GET', headers });
        if (res.status === 206 || res.status === 200) {
          const data = new Uint8Array(await res.arrayBuffer());
          return { status: res.status, data };
        }
        lastError = new Error(`Asset chunk download failed: HTTP ${res.status}`);
        // Jangan retry untuk error klien permanen selain 429/408
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          throw lastError;
        }
      } catch (err: any) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt >= this.chunkMaxRetries) {
          break;
        }
      }
      const delayMs = this.chunkRetryBaseMs * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delayMs));
    }
    throw lastError || new Error('Asset chunk download failed');
  }

  private async downloadAsset(asset: ManifestAsset) {
    const url = asset.url.startsWith('http') ? asset.url : `${this.serverUrl}${asset.url}`;
    const path = asset.url.startsWith('http') ? new URL(asset.url).pathname : asset.url;

    const hasResumableHost =
      typeof this.storage.getPartialAssetOffset === 'function' &&
      typeof this.storage.appendAssetChunk === 'function' &&
      typeof this.storage.commitAsset === 'function';

    // Jalur utama N1-3: unduhan potongan Range 8 MiB -> PUT ke host, resumable dari offset host, tanpa arrayBuffer() penuh
    if (hasResumableHost && typeof asset.size === 'number' && asset.size >= 0) {
      let offset = await this.storage.getPartialAssetOffset!(asset.sha256);
      if (offset > asset.size) {
        await this.storage.deleteAsset(asset.sha256);
        offset = 0;
      }

      if (asset.size === 0) {
        await this.storage.appendAssetChunk!(asset.sha256, 0, new Uint8Array(0));
      } else {
        while (offset < asset.size) {
          const end = Math.min(offset + this.chunkSizeBytes - 1, asset.size - 1);
          let chunkResult: { status: number; data: Uint8Array };
          try {
            chunkResult = await this.fetchRangeChunkWithRetry(url, path, offset, end);
          } catch (err) {
            await this.telemetry.recordEvent('asset_fail', {
              url: asset.url,
              sha256: asset.sha256,
              offset
            });
            throw err;
          }

          if (chunkResult.status === 200) {
            // Fallback bila server mengabaikan Range dan mengirim berkas utuh
            const remaining =
              offset === 0 ? chunkResult.data : chunkResult.data.subarray(offset);
            if (remaining.byteLength === 0) {
              throw new Error(`Empty response while downloading ${asset.url} at offset ${offset}`);
            }
            let pos = 0;
            while (pos < remaining.byteLength && offset < asset.size) {
              const sliceEnd = Math.min(pos + this.chunkSizeBytes, remaining.byteLength);
              const slice = remaining.subarray(pos, sliceEnd);
              offset = await this.storage.appendAssetChunk!(asset.sha256, offset, slice);
              pos = sliceEnd;
            }
          } else {
            if (chunkResult.data.byteLength === 0) {
              await this.telemetry.recordEvent('asset_fail', {
                url: asset.url,
                sha256: asset.sha256,
                offset,
                reason: 'empty_chunk'
              });
              throw new Error(`Empty 206 chunk for ${asset.url} at offset ${offset}`);
            }
            offset = await this.storage.appendAssetChunk!(asset.sha256, offset, chunkResult.data);
          }
        }
      }

      try {
        await this.storage.commitAsset!(asset.sha256, asset.size, asset.mime);
      } catch (err) {
        await this.telemetry.recordEvent('asset_corrupt', {
          url: asset.url,
          sha256: asset.sha256
        });
        throw err;
      }
      return;
    }

    // Fallback untuk adaptor non-host (mode browser dev / mock unit test tanpa /__media/*)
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

  private async runAssetGarbageCollection(activeManifest: Manifest) {
    const referencedSha256s = new Set(Object.values(activeManifest.assets || {}).map((a) => a.sha256));
    // N1-4: Pertahankan pula aset yang direferensikan manifest sebelumnya agar rollback tetap utuh
    try {
      const prevRaw = await this.storage.getItem(PREV_MANIFEST_STORAGE_KEY);
      if (prevRaw) {
        const prev = JSON.parse(prevRaw) as Manifest;
        for (const a of Object.values(prev.assets || {})) {
          if (a?.sha256) referencedSha256s.add(a.sha256);
        }
      }
    } catch {
      // abaikan bila prev korup
    }
    const allStoredAssets = await this.storage.listAssets();
    const nowMs = this.clock ? this.clock.getCorrectedTimeMs() : Date.now();

    let unreferencedMap: Record<string, number> = {};
    try {
      const raw = await this.storage.getItem(GC_UNREFERENCED_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          unreferencedMap = parsed as Record<string, number>;
        }
      }
    } catch {
      unreferencedMap = {};
    }

    const storedSet = new Set(allStoredAssets);
    for (const key of Object.keys(unreferencedMap)) {
      if (!storedSet.has(key) || referencedSha256s.has(key)) {
        delete unreferencedMap[key];
      }
    }

    for (const sha of allStoredAssets) {
      if (referencedSha256s.has(sha)) {
        delete unreferencedMap[sha];
        continue;
      }
      const firstUnreferencedAt = unreferencedMap[sha];
      if (typeof firstUnreferencedAt !== 'number' || !Number.isFinite(firstUnreferencedAt)) {
        // Mulai hitung masa tenggang 24 jam sebelum dihapus
        unreferencedMap[sha] = nowMs;
      } else if (nowMs - firstUnreferencedAt >= this.gcGracePeriodMs) {
        await this.storage.deleteAsset(sha);
        delete unreferencedMap[sha];
      }
    }

    await this.storage.setItem(GC_UNREFERENCED_STORAGE_KEY, JSON.stringify(unreferencedMap));
  }
}
