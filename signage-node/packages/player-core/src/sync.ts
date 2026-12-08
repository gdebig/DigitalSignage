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
const GC_UNREFERENCED_STORAGE_KEY = 'asset_gc_unreferenced';

export interface SyncEngineOptions {
  chunkSizeBytes?: number;
  chunkMaxRetries?: number;
  chunkRetryBaseMs?: number;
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
    this.gcGracePeriodMs = options.gcGracePeriodMs ?? ASSET_GC_GRACE_PERIOD_HOURS * 3600 * 1000;
  }

  async init() {
    // Load last valid manifest from local storage (offline-first requirement)
    const saved = await this.storage.getItem('active_manifest');
    if (saved) {
      try {
        const manifest: Manifest = JSON.parse(saved);
        if (this.signer.verifyServerManifest(manifest)) {
          this.activeManifest = manifest;
          this.currentEtag = `W/"${manifest.version}"`;
          this.events.onManifestActivated?.(manifest);
        }
      } catch {}
    }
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
    } catch (err: any) {
      console.warn('SyncManifest encountered issue:', err.message);
      this.downloading = false;
      this.events.onSyncError?.(err);
      return false;
    }
  }

  private async ensureAssetsDownloaded(manifest: Manifest) {
    if (!manifest.assets) return;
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
            await this.downloadAsset(assetsToDownload[idx]);
          }
        })()
      );
    }
    await Promise.all(workers);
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
