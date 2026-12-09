import type { Manifest, ManifestItem } from '@signage/protocol';
import type { StorageAdapter } from './adapters.js';

export const DEFAULT_FALLBACK_URL = '/fallback.html';
export const DEFAULT_MEDIA_LOAD_TIMEOUT_MS = 2000;

export type ContentProfile = 'strict' | 'web-enabled';

/**
 * SN1-2 / ND-11: Sanitasi ketat nilai atribut HTML agar data dari manifest/server
 * tidak pernah memecah atribut atau menyuntikkan skrip.
 */
export function escapeHtmlAttr(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * SN1-2 / ND-11 / ND-12: Memvalidasi URL konten web (wajib https:// dan cocok domain_allowlist).
 */
export function isUrlAllowedByPolicy(rawUrl: string, allowlist: string[] = []): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return false;

  for (const rawRule of allowlist) {
    const rule = String(rawRule || '').trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(2);
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) {
        return true;
      }
    } else if (hostname === rule) {
      return true;
    }
  }
  return false;
}

export interface RendererOptions {
  containerElement?: any;
  volume?: number; // 0-100
  fallbackUrl?: string;
  contentProfile?: ContentProfile;
  onRenderError?: (item: ManifestItem, reason: string) => void;
}

export interface MediaLikeElement {
  tagName?: string;
  complete?: boolean;
  naturalWidth?: number;
  readyState?: number;
  networkState?: number;
  error?: unknown;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface MediaFailureGuardOptions {
  /** Batas waktu maksimum menunggu elemen media siap sebelum dilewati (N0-8: ≤ 2 dtk). */
  loadTimeoutMs?: number;
}

/**
 * N0-8: Mengawasi elemen media DOM (`<video>`, `<img>`, `<iframe>`) dan memanggil `onError`
 * paling lambat dalam `loadTimeoutMs` (default 2000 ms) jika elemen gagal dimuat atau macet.
 * Mengembalikan fungsi cleanup untuk melepas listener dan timer saat item berganti.
 */
export function attachMediaFailureGuard(
  el: MediaLikeElement | null | undefined,
  item: ManifestItem,
  onError: (item: ManifestItem, reason: string) => void,
  options: MediaFailureGuardOptions = {}
): () => void {
  if (!el) {
    return () => {};
  }

  const timeoutMs = Math.max(50, Math.min(options.loadTimeoutMs ?? DEFAULT_MEDIA_LOAD_TIMEOUT_MS, 2000));
  const tag = (el.tagName || '').toUpperCase();

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bound: Array<[string, () => void]> = [];

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    for (const [ev, fn] of bound) {
      el.removeEventListener(ev, fn);
    }
    bound.length = 0;
  };

  const fail = (reason: string) => {
    if (settled) return;
    settled = true;
    cleanup();
    onError(item, reason);
  };

  const succeed = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };

  const listen = (eventName: string, handler: () => void) => {
    bound.push([eventName, handler]);
    el.addEventListener(eventName, handler);
  };

  // Cek kondisi sinkron yang sudah diketahui
  if (el.error) {
    fail('media_element_error');
    return () => {};
  }

  if (tag === 'IMG') {
    if (el.complete) {
      if ((el.naturalWidth ?? 0) > 0) {
        return () => {};
      }
      fail('image_broken');
      return () => {};
    }
    listen('load', succeed);
    listen('error', () => fail('image_load_error'));
  } else if (tag === 'VIDEO') {
    if ((el.readyState ?? 0) >= 1) {
      // Tetap dengarkan error selama pemutaran berlangsung
      listen('error', () => fail('video_playback_error'));
      return cleanup;
    }
    listen('loadedmetadata', () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    listen('loadeddata', () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    listen('canplay', () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    listen('playing', () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    listen('error', () => fail('video_load_error'));
    listen('stalled', () => {
      // HTMLMediaElement.NETWORK_NO_SOURCE === 3
      if (el.networkState === 3) {
        fail('video_no_source');
      }
    });
  } else {
    listen('load', succeed);
    listen('error', () => fail('media_load_error'));
  }

  timer = setTimeout(() => {
    fail(tag === 'VIDEO' ? 'video_load_timeout' : 'media_load_timeout');
  }, timeoutMs);

  return cleanup;
}

export class Renderer {
  private volume = 80;
  private activeManifest: Manifest | null = null;
  private fallbackUrl: string;
  private contentProfile: ContentProfile;
  private onRenderError?: (item: ManifestItem, reason: string) => void;

  constructor(
    private storage: StorageAdapter,
    options: RendererOptions = {}
  ) {
    if (options.volume !== undefined) {
      this.volume = options.volume;
    }
    this.fallbackUrl = options.fallbackUrl || DEFAULT_FALLBACK_URL;
    this.contentProfile = options.contentProfile ?? 'strict';
    this.onRenderError = options.onRenderError;
  }

  setContentProfile(profile: ContentProfile) {
    this.contentProfile = profile;
  }

  getContentProfile(): ContentProfile {
    const manifestProfile = (this.activeManifest?.policy as any)?.content_profile;
    if (manifestProfile === 'web-enabled' || manifestProfile === 'strict') {
      return manifestProfile;
    }
    return this.contentProfile;
  }

  setManifest(manifest: Manifest | null) {
    this.activeManifest = manifest;
  }

  setVolume(volume: number) {
    this.volume = Math.max(0, Math.min(100, volume));
  }

  /**
   * N0-8: Halaman cadangan lokal statis (`fallback.html`) agar layar tidak pernah kosong.
   */
  renderFallback(): string {
    return `<iframe data-signage-fallback="true" src="${escapeHtmlAttr(this.fallbackUrl)}" title="Menunggu konten" style="width:100%;height:100%;border:none;background:#090d16;"></iframe>`;
  }

  async renderItem(item: ManifestItem | null): Promise<string> {
    if (!item) {
      return this.renderFallback();
    }

    if (item.type === 'web' || item.type === 'youtube') {
      // ND-12: Profil bawaan adalah `strict` (konten web & YouTube nonaktif)
      if (this.getContentProfile() !== 'web-enabled') {
        this.onRenderError?.(item, 'web_disabled_in_strict_profile');
        return this.renderFallback();
      }
      if (!item.url) {
        this.onRenderError?.(item, 'missing_url');
        return this.renderFallback();
      }
      const allowlist = this.activeManifest?.policy?.domain_allowlist ?? [];
      if (!isUrlAllowedByPolicy(item.url, allowlist)) {
        this.onRenderError?.(item, 'url_not_allowed');
        return this.renderFallback();
      }
      const safeSrc = escapeHtmlAttr(item.url.trim());
      // ND-11: sandbox="allow-scripts" tanpa allow-same-origin/popups/forms/top-navigation
      return `<iframe src="${safeSrc}" sandbox="allow-scripts" referrerpolicy="no-referrer" allow="" style="width:100%;height:100%;border:none;"></iframe>`;
    }

    if (item.type === 'image' || item.type === 'video' || item.type === 'animation') {
      const assetMeta =
        item.asset_id && this.activeManifest?.assets ? this.activeManifest.assets[item.asset_id] : null;
      const sha256 = assetMeta?.sha256 || item.asset_id;

      let uri = sha256 ? await this.storage.getAssetUri(sha256) : null;
      if (!uri && item.asset_id) {
        uri = await this.storage.getAssetUri(item.asset_id);
      }

      if (!uri) {
        this.onRenderError?.(item, 'asset_missing');
        return this.renderFallback();
      }

      const safeUri = escapeHtmlAttr(uri);
      if (item.type === 'image' || item.type === 'animation') {
        return `<img src="${safeUri}" alt="Signage Media" style="width:100%;height:100%;object-fit:contain;background:#000;" />`;
      }

      return `<video id="signage-active-video" src="${safeUri}" autoplay loop playsinline webkit-playsinline x5-playsinline preload="auto" disablepictureinpicture controlslist="nodownload nofullscreen noremoteplayback" style="width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none;transform:translateZ(0);will-change:transform;backface-visibility:hidden;"></video>`;
    }

    this.onRenderError?.(item, 'unsupported_type');
    return this.renderFallback();
  }
}
