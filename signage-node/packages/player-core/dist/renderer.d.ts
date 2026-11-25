import type { Manifest, ManifestItem } from '@signage/protocol';
import type { StorageAdapter } from './adapters.js';
export interface RendererOptions {
    containerElement?: any;
    volume?: number;
}
export declare class Renderer {
    private storage;
    private currentElement;
    private volume;
    private activeManifest;
    constructor(storage: StorageAdapter, options?: RendererOptions);
    setManifest(manifest: Manifest | null): void;
    setVolume(volume: number): void;
    renderItem(item: ManifestItem | null): Promise<string>;
}
//# sourceMappingURL=renderer.d.ts.map