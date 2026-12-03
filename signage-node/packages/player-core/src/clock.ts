import type { NetAdapter, StorageAdapter } from './adapters.js';

export const CLOCK_ANCHOR_STORAGE_KEY = 'clock_anchor';
export const DEFAULT_ANCHOR_PERSIST_INTERVAL_MS = 60_000;

export interface ClockAnchor {
  server_ms: number;
  saved_wall_ms: number;
}

/**
 * Clock Manager: Tracks offset between node local clock and authoritative server time,
 * bootstraps from unauthenticated `GET /healthz` before the first signed request (Kontrak §10-11, N0-2),
 * and persists a monotonic `clock_anchor` (ND-08 / ND-20 / SC-12) so power loss on
 * devices without battery-backed RTC cannot roll back time.
 */
export class ClockManager {
  private offsetMs = 0;
  private synchronized = false;
  private anchorServerMs = 0;
  private nowProvider: () => number;
  private periodicAnchorTimer: ReturnType<typeof setInterval> | null = null;

  constructor(nowProvider: () => number = () => Date.now()) {
    this.nowProvider = nowProvider;
  }

  updateFromServerTime(serverTimeMs: number, requestStartMs?: number, responseEndMs?: number) {
    if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) return;

    if (requestStartMs !== undefined && responseEndMs !== undefined) {
      // Calculate network latency and RTT midpoint
      const rtt = Math.max(0, responseEndMs - requestStartMs);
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

  /**
   * N0-2 / Kontrak §10.6 & §11:
   * Bootstrap initial clock offset from unauthenticated `GET /healthz` before first signed request.
   * Reads `X-Server-Time` header (preferred) or JSON `timestamp` field (works on 200 and 503).
   * Fail-safe offline: catches network errors and returns `false`.
   */
  async bootstrapFromHealthz(
    serverUrl: string,
    net?: Pick<NetAdapter, 'fetch'>,
    storage?: StorageAdapter
  ): Promise<boolean> {
    if (!serverUrl) return false;
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const healthzUrl = `${baseUrl}/healthz`;

    try {
      const reqStart = this.nowProvider();
      let serverTimeMs = NaN;

      if (net) {
        const res = await net.fetch(healthzUrl, { method: 'GET' });
        const resEnd = this.nowProvider();
        const headerVal = res.headers?.['x-server-time'] ?? res.headers?.['X-Server-Time'];
        if (headerVal !== undefined) {
          serverTimeMs = Number(headerVal);
        }
        if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) {
          try {
            const body = await res.json();
            if (typeof body?.timestamp === 'number') {
              serverTimeMs = body.timestamp;
            }
          } catch {
            // ignore non-JSON body
          }
        }
        if (Number.isFinite(serverTimeMs) && serverTimeMs > 0) {
          this.updateFromServerTime(serverTimeMs, reqStart, resEnd);
          if (storage) {
            await this.persistAnchor(storage);
          }
          return true;
        }
        return false;
      }

      if (typeof globalThis.fetch === 'function') {
        const res = await globalThis.fetch(healthzUrl, { method: 'GET' });
        const resEnd = this.nowProvider();
        const headerVal = res.headers.get('x-server-time');
        if (headerVal) {
          serverTimeMs = Number(headerVal);
        }
        if (!Number.isFinite(serverTimeMs) || serverTimeMs <= 0) {
          try {
            const body: any = await res.json();
            if (typeof body?.timestamp === 'number') {
              serverTimeMs = body.timestamp;
            }
          } catch {
            // ignore non-JSON body
          }
        }
        if (Number.isFinite(serverTimeMs) && serverTimeMs > 0) {
          this.updateFromServerTime(serverTimeMs, reqStart, resEnd);
          if (storage) {
            await this.persistAnchor(storage);
          }
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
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
    const corrected = this.now();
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

  startPeriodicAnchorPersistence(
    storage: StorageAdapter,
    intervalMs: number = DEFAULT_ANCHOR_PERSIST_INTERVAL_MS
  ) {
    this.stopPeriodicAnchorPersistence();
    this.periodicAnchorTimer = setInterval(() => {
      this.persistAnchor(storage).catch(() => {});
    }, intervalMs);
    if (typeof (this.periodicAnchorTimer as any)?.unref === 'function') {
      (this.periodicAnchorTimer as any).unref();
    }
  }

  stopPeriodicAnchorPersistence() {
    if (this.periodicAnchorTimer !== null) {
      clearInterval(this.periodicAnchorTimer);
      this.periodicAnchorTimer = null;
    }
  }

  getRawNowMs(): number {
    return this.nowProvider();
  }

  /**
   * Authoritative monotonic effective time: `max(Date.now() + offset, anchor.server_ms)`.
   */
  now(): number {
    const raw = this.nowProvider() + this.offsetMs;
    if (this.anchorServerMs > 0) {
      return Math.max(raw, this.anchorServerMs);
    }
    return raw;
  }

  getCorrectedTimeMs(): number {
    return this.now();
  }

  getCorrectedTimeSec(): number {
    return Math.floor(this.now() / 1000);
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
