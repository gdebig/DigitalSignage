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

export interface SchedulerOptions {
  /** Jeda sebelum item yang gagal dicoba ulang pada manifest yang sama (default 60 dtk). */
  failureCooldownMs?: number;
}

export class Scheduler {
  private activeManifest: Manifest | null = null;
  private currentItem: ManifestItem | null = null;
  private tickTimer?: NodeJS.Timeout;
  private elapsedSecondsInCycle = 0;
  private failedItems = new Map<string, number>();
  private failureCooldownMs: number;

  constructor(
    private clock: ClockManager,
    private events: SchedulerEvents = {},
    options: SchedulerOptions = {}
  ) {
    this.failureCooldownMs = options.failureCooldownMs ?? 60_000;
  }

  setManifest(manifest: Manifest | null) {
    this.activeManifest = manifest;
    this.elapsedSecondsInCycle = 0;
    this.currentItem = null;
    this.failedItems.clear();
    this.evaluate(true);
  }

  /**
   * N0-8: Menandai item sebagai gagal/rusak dan segera melompat ke item sehat berikutnya
   * (atau `null` agar layar menampilkan fallback.html bila semua item gagal).
   * Mengembalikan `true` jika item baru ditandai gagal, `false` jika sudah ditandai sebelumnya.
   */
  reportItemFailure(itemId: string): boolean {
    const nowMs = this.clock.getCorrectedTimeMs();
    this.pruneExpiredFailures(nowMs);
    if (this.failedItems.has(itemId)) {
      return false;
    }
    this.failedItems.set(itemId, nowMs);
    this.evaluate(true);
    return true;
  }

  isItemFailed(itemId: string): boolean {
    this.pruneExpiredFailures(this.clock.getCorrectedTimeMs());
    return this.failedItems.has(itemId);
  }

  private pruneExpiredFailures(nowMs: number) {
    if (this.failureCooldownMs <= 0) return;
    for (const [id, failedAt] of this.failedItems.entries()) {
      if (nowMs - failedAt >= this.failureCooldownMs) {
        this.failedItems.delete(id);
      }
    }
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
      if (force || this.currentItem !== null) {
        this.currentItem = null;
        this.events.onItemChange?.(null, 0);
      }
      return;
    }

    const currentTimestamp = this.clock.getCorrectedTimeMs();
    this.pruneExpiredFailures(currentTimestamp);

    const activeItems = resolveManifestItems(this.activeManifest, {
      timestamp: currentTimestamp,
      timezone: this.activeManifest.screen.timezone
    });

    const healthyItems = activeItems.filter((item) => !this.failedItems.has(item.id));
    const state = getPlaybackState(healthyItems, this.elapsedSecondsInCycle);

    if (force || state.current?.id !== this.currentItem?.id) {
      this.currentItem = state.current;
      this.events.onItemChange?.(state.current, state.remainingSeconds);
    }
  }

  getCurrentItem(): ManifestItem | null {
    return this.currentItem;
  }
}
