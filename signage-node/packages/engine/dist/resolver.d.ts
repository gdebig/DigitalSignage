import type { Manifest, ManifestItem } from '@signage/protocol';
export interface ResolveOptions {
    timestamp: number;
    screenTarget?: Record<string, any>;
    screenOrientation?: string;
    timezone?: string;
}
export interface ActivePlaylistResult {
    activeItems: ManifestItem[];
    currentItem: ManifestItem | null;
    nextItem: ManifestItem | null;
}
/**
 * Check if a single item's schedule is active at the given timestamp
 */
export declare function isItemActive(item: ManifestItem, timestamp: number, timezone?: string): boolean;
/**
 * Check if item matches target conditions
 */
export declare function matchesTarget(item: ManifestItem, screenTarget?: Record<string, any>, screenOrientation?: string): boolean;
/**
 * Resolve full manifest to find currently eligible playlist items sorted by priority
 */
export declare function resolveManifestItems(manifest: Manifest, options: ResolveOptions): ManifestItem[];
/**
 * Calculate playback sequence / rotation for an active list of items.
 * If there are multiple items with the highest priority, cycle between them based on durations.
 */
export declare function getPlaybackState(activeItems: ManifestItem[], elapsedSeconds: number): {
    current: ManifestItem | null;
    remainingSeconds: number;
    next: ManifestItem | null;
};
//# sourceMappingURL=resolver.d.ts.map