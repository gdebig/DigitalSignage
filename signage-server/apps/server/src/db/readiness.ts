export interface PgReadinessOptions {
  initialRetryMs?: number;
  maxRetryMs?: number;
}

const DEFAULT_INITIAL_RETRY_MS = 500;
const DEFAULT_MAX_RETRY_MS = 15_000;

/**
 * S1-4: Backoff eksponensial untuk mencoba ulang koneksi/migrasi PostgreSQL
 * ketika server dimulai sebelum PostgreSQL siap.
 */
export function computePgRetryDelayMs(
  attempt: number,
  initialMs = DEFAULT_INITIAL_RETRY_MS,
  maxMs = DEFAULT_MAX_RETRY_MS
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const safeInitial = Math.max(10, Math.floor(initialMs));
  const safeMax = Math.max(safeInitial, Math.floor(maxMs));
  const delay = safeInitial * Math.pow(2, Math.min(safeAttempt, 20));
  return Math.min(delay, safeMax);
}

/**
 * S1-4: Pengelola kesiapan repositori asinkron (PostgreSQL).
 * - Mencoba inisialisasi sekali saat `start()`.
 * - Bila gagal (PG belum siap), TIDAK melempar galat / TIDAK mematikan server;
 *   menjadwalkan coba ulang dengan backoff eksponensial hingga PG siap.
 * - Timer dibersihkan saat `stop()` (shutdown Fastify).
 */
export class PgReadinessManager {
  private ready = false;
  private stopped = false;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private readonly initialRetryMs: number;
  private readonly maxRetryMs: number;

  constructor(
    private readonly initializeFn: () => Promise<void>,
    options: PgReadinessOptions = {}
  ) {
    this.initialRetryMs = options.initialRetryMs ?? DEFAULT_INITIAL_RETRY_MS;
    this.maxRetryMs = options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
  }

  public isReady(): boolean {
    return this.ready;
  }

  public getRetryAttempts(): number {
    return this.attempt;
  }

  public async start(): Promise<boolean> {
    if (this.stopped || this.ready) return this.ready;
    return await this.tryOnce();
  }

  private async tryOnce(): Promise<boolean> {
    if (this.stopped || this.ready) return this.ready;
    try {
      await this.initializeFn();
      this.ready = true;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      return true;
    } catch (err: any) {
      if (this.stopped) return false;
      const delayMs = computePgRetryDelayMs(this.attempt, this.initialRetryMs, this.maxRetryMs);
      this.attempt += 1;
      console.warn(
        `[S1-4] PostgreSQL belum siap (percobaan #${this.attempt}, coba ulang dalam ${delayMs} ms): ${err?.message || String(err)}`
      );
      this.scheduleNext(delayMs);
      return false;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped || this.ready) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.tryOnce();
    }, delayMs);
    if (typeof this.retryTimer.unref === 'function') {
      this.retryTimer.unref();
    }
  }

  public stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
