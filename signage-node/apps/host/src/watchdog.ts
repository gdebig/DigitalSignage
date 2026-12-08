import { createHash } from 'node:crypto';
import { createReadStream, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { HostMediaStore } from './media.js';
import { sendSdNotify, type SdNotifyOptions } from './sd-notify.js';
import { ensureSecureDir, writeAtomicSecureFile } from './storage.js';

export const DEFAULT_WATCHDOG_MAX_SILENCE_MS = 60_000; // 60 dtk (WatchdogSec=60)
export const DEFAULT_WATCHDOG_TICK_MS = 20_000; // 1/3 dari WatchdogSec=60

export interface IntegrityCheckStatus {
  running: boolean;
  completed: boolean;
  checked: number;
  corruptedRemoved: string[];
}

export interface HostWatchdogOptions {
  stateDir: string;
  maxSilenceMs?: number;
  nowProvider?: () => number;
  sdNotifyOptions?: SdNotifyOptions;
}

function hashFileStreaming(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * N1-6: Watchdog & deteksi unclean shutdown (`run/running.lock`):
 * - Menerima denyut `POST /__alive` dari halaman renderer (tiap 10 dtk)
 * - Mengirim `sd_notify WATCHDOG=1` HANYA bila denyut terakhir <= 60 dtk
 * - Menulis `run/running.lock` saat start dan menghapus saat stop bersih; bila lock sudah ada saat start ->
 *   menandai `unclean_shutdown` dan menjalankan verifikasi integritas media bertahap di latar.
 */
export class HostWatchdog {
  private readonly runDir: string;
  private readonly lockPath: string;
  private readonly maxSilenceMs: number;
  private readonly nowProvider: () => number;
  private readonly sdNotifyOptions: SdNotifyOptions;

  private lastAliveAtMs: number;
  private aliveCount = 0;
  private uncleanShutdown = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  private integrityStatus: IntegrityCheckStatus = {
    running: false,
    completed: false,
    checked: 0,
    corruptedRemoved: []
  };

  constructor(options: HostWatchdogOptions) {
    this.runDir = join(options.stateDir, 'run');
    this.lockPath = join(this.runDir, 'running.lock');
    this.maxSilenceMs = options.maxSilenceMs ?? DEFAULT_WATCHDOG_MAX_SILENCE_MS;
    this.nowProvider = options.nowProvider ?? (() => Date.now());
    this.sdNotifyOptions = options.sdNotifyOptions ?? {};
    this.lastAliveAtMs = this.nowProvider();
  }

  public acquireLock(): boolean {
    ensureSecureDir(this.runDir);
    this.uncleanShutdown = existsSync(this.lockPath);
    writeAtomicSecureFile(
      this.lockPath,
      JSON.stringify({ pid: process.pid, started_at: this.nowProvider() }),
      { backup: false }
    );
    this.lastAliveAtMs = this.nowProvider();
    this.stopped = false;
    return this.uncleanShutdown;
  }

  public releaseLock(): void {
    this.stopped = true;
    this.stopTimer();
    if (existsSync(this.lockPath)) {
      rmSync(this.lockPath, { force: true });
    }
  }

  public wasUncleanShutdown(): boolean {
    return this.uncleanShutdown;
  }

  public recordAlive(): number {
    const now = this.nowProvider();
    this.lastAliveAtMs = now;
    this.aliveCount += 1;
    return now;
  }

  public getAliveCount(): number {
    return this.aliveCount;
  }

  public getLastAliveAgeMs(): number {
    return Math.max(0, this.nowProvider() - this.lastAliveAtMs);
  }

  public isRendererAlive(): boolean {
    return this.getLastAliveAgeMs() <= this.maxSilenceMs;
  }

  public getIntegrityCheckStatus(): IntegrityCheckStatus {
    return {
      ...this.integrityStatus,
      corruptedRemoved: [...this.integrityStatus.corruptedRemoved]
    };
  }

  public async tick(): Promise<boolean> {
    if (!this.isRendererAlive()) {
      return false;
    }
    await sendSdNotify('WATCHDOG=1', this.sdNotifyOptions);
    return true;
  }

  public startTimer(intervalMs = DEFAULT_WATCHDOG_TICK_MS): void {
    this.stopTimer();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    if (typeof (this.timer as any).unref === 'function') {
      (this.timer as any).unref();
    }
  }

  public stopTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Memverifikasi integritas seluruh berkas media committed satu per satu secara bertahap di latar.
   * Berkas yang SHA-256 aktualnya tidak cocok dengan namanya dihapus agar SyncEngine mengunduh ulang.
   */
  public startBackgroundIntegrityCheck(mediaStore: HostMediaStore): void {
    if (this.integrityStatus.running) return;
    this.integrityStatus = {
      running: true,
      completed: false,
      checked: 0,
      corruptedRemoved: []
    };

    const runScan = async () => {
      try {
        const shas = mediaStore.listCommitted();
        for (const sha of shas) {
          if (this.stopped) return;
          const filePath = join(mediaStore.mediaDir, sha);
          if (!existsSync(filePath)) continue;
          try {
            const actual = await hashFileStreaming(filePath);
            this.integrityStatus.checked += 1;
            if (actual !== sha) {
              mediaStore.deleteAsset(sha);
              this.integrityStatus.corruptedRemoved.push(sha);
            }
          } catch {
            // File mungkin sedang dihapus/berubah
          }
          // Yield event loop antar berkas agar tidak memblokir streaming/UI
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } finally {
        this.integrityStatus.running = false;
        this.integrityStatus.completed = true;
      }
    };

    setImmediate(() => {
      void runScan();
    });
  }
}
