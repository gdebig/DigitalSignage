import { PAIRING_RATE_LIMIT_MAX_PER_MINUTE } from '@signage/protocol';

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface PairingRateLimiterOptions {
  maxRequests?: number;
  windowMs?: number;
  nowProvider?: () => number;
}

/**
 * S1-5: Pembatas laju per-IP berbasis jendela geser (default 10 permintaan / 60 detik / IP)
 * untuk melindungi endpoint pairing & registrasi dari brute-force.
 */
export class PairingRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly nowProvider: () => number;

  constructor(options: PairingRateLimiterOptions = {}) {
    this.maxRequests = options.maxRequests ?? PAIRING_RATE_LIMIT_MAX_PER_MINUTE;
    this.windowMs = options.windowMs ?? 60_000;
    this.nowProvider = options.nowProvider ?? (() => Date.now());
  }

  public consume(clientKey: string): RateLimitDecision {
    const now = this.nowProvider();
    const key = (clientKey || 'unknown').trim() || 'unknown';
    const cutoff = now - this.windowMs;

    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      const oldest = active[0];
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - now);
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000)
      };
    }

    active.push(now);
    this.buckets.set(key, active);

    // Pembersihan berkala agar memori tidak tumbuh tanpa batas
    if (this.buckets.size > 2000) {
      for (const [k, timestamps] of this.buckets.entries()) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          this.buckets.delete(k);
        }
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSeconds: 0
    };
  }
}
