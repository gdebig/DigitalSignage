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

  constructor(
    private net: NetAdapter,
    private storage: StorageAdapter,
    private signer: SignerManager,
    private telemetry: TelemetryManager,
    private serverUrl: string,
    private events: SyncEvents = {},
    private clock?: ClockManager
  ) {}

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

    const parallelLimit = manifest.policy?.download_parallel || DOWNLOAD_PARALLEL_DEFAULT;
    for (let i = 0; i < assetsToDownload.length; i += parallelLimit) {
      const batch = assetsToDownload.slice(i, i + parallelLimit);
      await Promise.all(batch.map((asset) => this.downloadAsset(asset)));
    }
  }

  private async downloadAsset(asset: ManifestAsset) {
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

  private async runAssetGarbageCollection(activeManifest: Manifest) {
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
