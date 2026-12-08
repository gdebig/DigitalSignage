import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync
} from 'node:fs';
import { cpus, freemem, loadavg, tmpdir, totalmem, uptime } from 'node:os';
import { join } from 'node:path';

export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024; // 2 MiB (ND-18)

export interface SystemInfoSnapshot {
  free_bytes: number;
  total_bytes: number;
  cpu: number;
  mem: number;
  temp_c: number | null;
  uptime_s: number;
}

export interface SysInfoOptions {
  thermalDir?: string;
}

interface CpuTotals {
  idle: number;
  total: number;
}

let prevCpuTotals: CpuTotals | null = null;

function sampleCpuTotals(): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.irq +
      cpu.times.idle;
  }
  return { idle, total };
}

function readCpuPercent(): number {
  const current = sampleCpuTotals();
  if (prevCpuTotals && current.total > prevCpuTotals.total) {
    const idleDelta = current.idle - prevCpuTotals.idle;
    const totalDelta = current.total - prevCpuTotals.total;
    prevCpuTotals = current;
    const pct = ((totalDelta - idleDelta) / totalDelta) * 100;
    return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
  }
  prevCpuTotals = current;
  const count = Math.max(1, cpus().length);
  const pct = (loadavg()[0] / count) * 100;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

function readThermalTempC(thermalDir = '/sys/class/thermal'): number | null {
  try {
    if (!existsSync(thermalDir)) return null;
    const entries = readdirSync(thermalDir)
      .filter((e) => e.startsWith('thermal_zone'))
      .sort();
    for (const zone of entries) {
      const tempFile = join(thermalDir, zone, 'temp');
      if (!existsSync(tempFile)) continue;
      try {
        const raw = readFileSync(tempFile, 'utf8').trim();
        const milli = Number(raw);
        if (Number.isFinite(milli)) {
          const degC = milli > 200 ? milli / 1000 : milli;
          if (degC >= -20 && degC <= 150) {
            return Math.round(degC * 10) / 10;
          }
        }
      } catch {
        // lanjut ke zona berikutnya
      }
    }
  } catch {
    // tidak ada sensor suhu terbaca
  }
  return null;
}

/**
 * N1-7: Membaca telemetri sistem nyata dari OS (`statfs`, CPU, memori, `/sys/class/thermal`, uptime).
 */
export function readSystemInfo(
  stateDir: string,
  options: SysInfoOptions = {}
): SystemInfoSnapshot {
  let freeBytes = 0;
  let totalBytes = 0;
  try {
    const st = statfsSync(stateDir);
    freeBytes = Number(st.bavail) * Number(st.bsize);
    totalBytes = Number(st.blocks) * Number(st.bsize);
  } catch {
    freeBytes = 0;
    totalBytes = 0;
  }

  const totalMem = totalmem();
  const freeMem = freemem();
  const memPercent =
    totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10 : 0;

  return {
    free_bytes: Math.max(0, Math.floor(freeBytes)),
    total_bytes: Math.max(0, Math.floor(totalBytes)),
    cpu: readCpuPercent(),
    mem: Math.max(0, Math.min(100, memPercent)),
    temp_c: readThermalTempC(options.thermalDir),
    uptime_s: Math.max(0, Math.floor(uptime()))
  };
}

function runCaptureCommand(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

async function defaultSystemScreenshotCapturer(): Promise<Buffer | null> {
  const outPath = join(tmpdir(), `signage-shot-${process.pid}-${randomBytes(6).toString('hex')}.jpg`);
  const candidates: Array<[string, string[]]> = [
    ['grim', ['-t', 'jpeg', '-q', '80', outPath]],
    ['scrot', ['-q', '80', outPath]],
    ['import', ['-window', 'root', '-quality', '80', `jpeg:${outPath}`]]
  ];

  try {
    for (const [cmd, args] of candidates) {
      const ok = await runCaptureCommand(cmd, args);
      if (ok && existsSync(outPath)) {
        const buf = readFileSync(outPath);
        if (buf.length > 0) {
          return buf;
        }
      }
    }
    return null;
  } finally {
    if (existsSync(outPath)) {
      try {
        rmSync(outPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export interface ScreenshotCaptureOptions {
  capturer?: () => Promise<Buffer | null>;
  maxBytes?: number;
}

/**
 * N1-7 / ND-18: Menangkap layar nyata (JPEG/PNG <= 2 MiB) via grim/scrot/import.
 * Mengembalikan `null` bila tangkapan layar tidak tersedia (tidak pernah menghasilkan kanvas palsu).
 */
export async function captureHostScreenshot(
  options: ScreenshotCaptureOptions = {}
): Promise<{ dataUrl: string; bytes: number; mime: string } | null> {
  const capturer = options.capturer ?? defaultSystemScreenshotCapturer;
  const maxBytes = options.maxBytes ?? MAX_SCREENSHOT_BYTES;

  const buf = await capturer();
  if (!buf || buf.length === 0 || buf.length > maxBytes) {
    return null;
  }

  const isPng =
    buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const mime = isPng ? 'image/png' : 'image/jpeg';
  return {
    dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
    bytes: buf.length,
    mime
  };
}
