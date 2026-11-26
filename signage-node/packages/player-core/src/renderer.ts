import type { Manifest, ManifestItem } from '@signage/protocol';
import type { StorageAdapter } from './adapters.js';

export interface RendererOptions {
  containerElement?: any;
  volume?: number; // 0-100
}

export class Renderer {
  private currentElement: any = null;
  private volume = 80;
  private activeManifest: Manifest | null = null;

  constructor(
    private storage: StorageAdapter,
    options: RendererOptions = {}
  ) {
    if (options.volume !== undefined) {
      this.volume = options.volume;
    }
  }

  setManifest(manifest: Manifest | null) {
    this.activeManifest = manifest;
  }

  setVolume(volume: number) {
    this.volume = Math.max(0, Math.min(100, volume));
  }

  async renderItem(item: ManifestItem | null): Promise<string> {
    if (!item) {
      const screenName = this.activeManifest?.screen?.name || 'Signage Display';
      return `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;background:#090d16;color:#94a3b8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:2rem;">
          <div style="font-size:3.5rem;margin-bottom:1rem;line-height:1;">📺</div>
          <h2 style="color:#38bdf8;margin:0 0 0.5rem 0;font-size:1.5rem;font-weight:600;">Layar Terhubung & Siap</h2>
          <p style="margin:0 0 1rem 0;font-size:1rem;color:#e2e8f0;">${screenName}</p>
          <div style="padding:0.6rem 1.2rem;background:#1e293b;border:1px solid #334155;border-radius:6px;font-size:0.85rem;color:#94a3b8;">
            Menunggu penugasan playlist atau video dari CMS Server...
          </div>
        </div>
      `;
    }

    // Resolve asset sha256 and URI
    const assetMeta = item.asset_id && this.activeManifest?.assets ? this.activeManifest.assets[item.asset_id] : null;
    const sha256 = assetMeta?.sha256 || item.asset_id;

    let uri = sha256 ? await this.storage.getAssetUri(sha256) : null;
    if (!uri && item.asset_id) {
      uri = await this.storage.getAssetUri(item.asset_id);
    }
    if (!uri) {
      return `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;background:#090d16;color:#94a3b8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;text-align:center;padding:2rem;">
          <div style="width:36px;height:36px;border:3px solid #38bdf8;border-top-color:transparent;border-radius:50%;animation:spin 1s linear infinite;margin-bottom:1rem;"></div>
          <p style="margin:0;color:#e2e8f0;font-size:1.1rem;font-weight:500;">Memuat konten video...</p>
          <p style="margin:0.4rem 0 0 0;color:#64748b;font-size:0.85rem;">Menyiapkan pemutaran lokal...</p>
        </div>
      `;
    }

    if (item.type === 'image') {
      return `<img src="${uri || ''}" alt="Signage Media" style="width:100%;height:100%;object-fit:contain;background:#000;" />`;
    }

    if (item.type === 'video') {
      const volFraction = (this.volume / 100).toFixed(2);
      return `<video id="signage-active-video" src="${uri || ''}" autoplay loop playsinline webkit-playsinline x5-playsinline preload="auto" disablepictureinpicture controlslist="nodownload nofullscreen noremoteplayback" style="width:100%;height:100%;object-fit:contain;background:#000;pointer-events:none;transform:translateZ(0);will-change:transform;backface-visibility:hidden;"></video>`;
    }

    if (item.type === 'web' && item.url) {
      return `<iframe src="${item.url}" sandbox="allow-scripts" style="width:100%;height:100%;border:none;"></iframe>`;
    }

    return `<div class="signage-placeholder">${item.id}</div>`;
  }
}
