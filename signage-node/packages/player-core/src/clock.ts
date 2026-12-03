import type { StorageAdapter } from './adapters.js';

export const CLOCK_ANCHOR_STORAGE_KEY = 'clock_anchor';

export interface ClockAnchor {
  server_ms: number;
  saved_wall_ms: number;
}

/**
 * Clock Manager: Tracks offset between node local clock and authoritative server time,
 * and persists a monotonic `clock_anchor` (ND-08 / ND-20 / SC-12) so power loss on
 * devices without battery-backed RTC cannot roll back time to bypass PIN lockout.
 */
export class ClockManager {
  private offsetMs = 0;
  private synchronized = false;
  private anchorServerMs = 0;
  private nowProvider: () => number;

  constructor(nowProvider: () => number = () => Date.now()) {
    this.nowProvider = nowProvider;
  }

  updateFromServerTime(serverTimeMs: number, requestStartMs?: number, responseEndMs?: number) {
    if (requestStartMs !== undefined && responseEndMs !== undefined) {
      // Calculate network latency and RTT midpoint
      const rtt = responseEndMs - requestStartMs;
      const midpoint = requestStartMs + Math.floor(rtt / 2);
      this.offsetMs = serverTimeMs - midpoint;
    } else {
      this.offsetMs = serverTimeMs - this.nowProvider();
    }
    if (serverTimeMs > this.anchorServerMs) {
      this.anchorServerMs = serverTimeMs;
    }
    this.synchronized = true;
  }

  async loadAnchor(storage: StorageAdapter): Promise<ClockAnchor | null> {
    try {
      const raw = await storage.getItem(CLOCK_ANCHOR_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<ClockAnchor>;
      if (typeof parsed.server_ms === 'number' && Number.isFinite(parsed.server_ms) && parsed.server_ms > 0) {
        if (parsed.server_ms > this.anchorServerMs) {
          this.anchorServerMs = parsed.server_ms;
        }
        return {
          server_ms: parsed.server_ms,
          saved_wall_ms: typeof parsed.saved_wall_ms === 'number' ? parsed.saved_wall_ms : 0
        };
      }
    } catch {
      // Ignore corrupt anchor
    }
    return null;
  }

  async persistAnchor(storage: StorageAdapter): Promise<ClockAnchor> {
    const corrected = this.getCorrectedTimeMs();
    if (corrected > this.anchorServerMs) {
      this.anchorServerMs = corrected;
    }
    const anchor: ClockAnchor = {
      server_ms: this.anchorServerMs,
      saved_wall_ms: this.nowProvider()
    };
    await storage.setItem(CLOCK_ANCHOR_STORAGE_KEY, JSON.stringify(anchor));
    return anchor;
  }

  getCorrectedTimeMs(): number {
    const raw = this.nowProvider() + this.offsetMs;
    if (this.anchorServerMs > 0) {
      return Math.max(raw, this.anchorServerMs);
    }
    return raw;
  }

  getCorrectedTimeSec(): number {
    return Math.floor(this.getCorrectedTimeMs() / 1000);
  }

  getOffsetMs(): number {
    return this.offsetMs;
  }

  getAnchorServerMs(): number {
    return this.anchorServerMs;
  }

  isSynchronized(): boolean {
    return this.synchronized;
  }
}
