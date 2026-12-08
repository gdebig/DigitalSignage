import type { Manifest, ManifestItem } from '@signage/protocol';
import { isRRuleActive } from './rrule.js';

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
 * Check if a single item's validity window (`valid_from`/`valid_to`) and schedule are active at the given timestamp
 */
export function isItemActive(
  item: ManifestItem,
  timestamp: number,
  timezone: string = 'UTC'
): boolean {
  // N2-1: Periksa valid_from / valid_to terlebih dahulu (fail-closed bila format tanggal tidak valid)
  if (item.valid_from !== undefined && item.valid_from !== '') {
    const validFromMs = Date.parse(item.valid_from);
    if (!Number.isFinite(validFromMs) || timestamp < validFromMs) {
      return false;
    }
  }
  if (item.valid_to !== undefined && item.valid_to !== '') {
    const validToMs = Date.parse(item.valid_to);
    if (!Number.isFinite(validToMs) || timestamp > validToMs) {
      return false;
    }
  }

  if (!item.schedule) {
    return true; // No schedule means always active within validity window
  }

  const { start, end, rrule } = item.schedule;

  const startMs = start ? Date.parse(start) : 0;
  const endMs = end ? Date.parse(end) : Number.POSITIVE_INFINITY;
  if ((start && !Number.isFinite(startMs)) || (end && !Number.isFinite(endMs))) {
    return false;
  }

  if (timestamp < startMs || timestamp > endMs) {
    return false;
  }

  if (rrule) {
    return isRRuleActive(rrule, timestamp, startMs, timezone);
  }

  return true;
}

/**
 * Check if item matches target conditions
 */
export function matchesTarget(
  item: ManifestItem,
  screenTarget?: Record<string, any>,
  screenOrientation?: string
): boolean {
  if (!item.target) return true;

  if (screenOrientation && item.target.orientation) {
    if (item.target.orientation !== screenOrientation) {
      return false;
    }
  }

  if (screenTarget) {
    for (const [key, val] of Object.entries(item.target)) {
      if (key === 'orientation') continue;
      if (screenTarget[key] !== undefined && screenTarget[key] !== val) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Resolve full manifest to find currently eligible playlist items sorted by priority
 */
export function resolveManifestItems(
  manifest: Manifest,
  options: ResolveOptions
): ManifestItem[] {
  const { timestamp, screenTarget, screenOrientation } = options;
  const timezone = options.timezone || manifest.screen.timezone || 'UTC';
  const orientation = screenOrientation || manifest.screen.orientation;

  const resolved: ManifestItem[] = [];

  function traverse(itemId: string) {
    const item = manifest.items[itemId];
    if (!item) return;

    if (!isItemActive(item, timestamp, timezone)) {
      return;
    }

    if (!matchesTarget(item, screenTarget, orientation)) {
      return;
    }

    if (item.type === 'playlist') {
      if (item.children && item.children.length > 0) {
        for (const childId of item.children) {
          traverse(childId);
        }
      }
    } else {
      resolved.push(item);
    }
  }

  if (manifest.root && manifest.items[manifest.root]) {
    traverse(manifest.root);
  }

  // Sort by priority descending (higher number = higher priority)
  resolved.sort((a, b) => b.priority - a.priority);

  return resolved;
}

/**
 * Calculate playback sequence / rotation for an active list of items.
 * If there are multiple items with the highest priority, cycle between them based on durations.
 */
export function getPlaybackState(
  activeItems: ManifestItem[],
  elapsedSeconds: number
): { current: ManifestItem | null; remainingSeconds: number; next: ManifestItem | null } {
  if (activeItems.length === 0) {
    return { current: null, remainingSeconds: 0, next: null };
  }

  const topPriority = activeItems[0].priority;
  const topItems = activeItems.filter((it) => it.priority === topPriority);

  if (topItems.length === 1) {
    const duration = topItems[0].duration || 10;
    const remaining = duration - (elapsedSeconds % duration);
    return {
      current: topItems[0],
      remainingSeconds: remaining,
      next: topItems[0]
    };
  }

  let totalDuration = 0;
  for (const item of topItems) {
    totalDuration += item.duration || 10;
  }

  let cycleTime = elapsedSeconds % totalDuration;
  let current: ManifestItem = topItems[0];
  let remainingSeconds = 10;
  let nextIndex = 0;

  for (let i = 0; i < topItems.length; i++) {
    const dur = topItems[i].duration || 10;
    if (cycleTime < dur) {
      current = topItems[i];
      remainingSeconds = dur - cycleTime;
      nextIndex = (i + 1) % topItems.length;
      break;
    }
    cycleTime -= dur;
  }

  return {
    current,
    remainingSeconds,
    next: topItems[nextIndex]
  };
}
