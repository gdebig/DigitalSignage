import {
  resolveManifestItems,
  getPlaybackState,
  type ActivePlaylistResult
} from '@signage/engine';
import type { Manifest, ManifestItem } from '@signage/protocol';
import type { ClockManager } from './clock.js';

export interface SchedulerEvents {
  onItemChange?: (item: ManifestItem | null, remainingSec: number) => void;
}

export class Scheduler {
  private activeManifest: Manifest | null = null;
  private currentItem: ManifestItem | null = null;
  private tickTimer?: NodeJS.Timeout;
  private elapsedSecondsInCycle = 0;

  constructor(
    private clock: ClockManager,
    private events: SchedulerEvents = {}
  ) {}

  setManifest(manifest: Manifest | null) {
    this.activeManifest = manifest;
    this.elapsedSecondsInCycle = 0;
    this.currentItem = null;
    this.evaluate(true);
  }

  start() {
    this.tickTimer = setInterval(() => {
      this.elapsedSecondsInCycle++;
      this.evaluate();
    }, 1000);
  }

  stop() {
    if (this.tickTimer) clearInterval(this.tickTimer);
  }

  evaluate(force = false) {
    if (!this.activeManifest) {
      if (this.currentItem !== null) {
        this.currentItem = null;
        this.events.onItemChange?.(null, 0);
      }
      return;
    }

    const currentTimestamp = this.clock.getCorrectedTimeMs();
    const activeItems = resolveManifestItems(this.activeManifest, {
      timestamp: currentTimestamp,
      timezone: this.activeManifest.screen.timezone
    });

    const state = getPlaybackState(activeItems, this.elapsedSecondsInCycle);

    if (force || state.current?.id !== this.currentItem?.id) {
      this.currentItem = state.current;
      this.events.onItemChange?.(state.current, state.remainingSeconds);
    }
  }

  getCurrentItem(): ManifestItem | null {
    return this.currentItem;
  }
}
