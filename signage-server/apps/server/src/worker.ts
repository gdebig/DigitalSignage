import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config/index.js';
import { safeJoin, safeJoinExistingFile } from './security/safe-join.js';
import { applySecureProcessUmask } from './security/secrets.js';

export interface FileMaintenanceOptions {
  partMaxAgeMs?: number;
  tmpMaxAgeMs?: number;
  nowMs?: number;
}

export interface FileMaintenanceResult {
  removedParts: number;
  removedTmpFiles: number;
}

const DEFAULT_PART_MAX_AGE_MS = 60 * 60 * 1000; // 1 jam
const DEFAULT_TMP_MAX_AGE_MS = 30 * 60 * 1000; // 30 menit

/**
 * S0-3 / AGENTS #12:
 * Worker HANYA menjalankan tugas pemeliharaan berkas (pembersihan `.part` yatim & berkas `.tmp`
 * tangkapan layar lama). Worker TIDAK PERNAH membuka, membaca, atau menulis `db.json` maupun
 * mengubah status layar — `app` adalah satu-satunya penulis state.
 */
export function runFileMaintenance(
  storageDir: string,
  options?: FileMaintenanceOptions
): FileMaintenanceResult {
  const now = options?.nowMs ?? Date.now();
  const partMaxAgeMs = options?.partMaxAgeMs ?? DEFAULT_PART_MAX_AGE_MS;
  const tmpMaxAgeMs = options?.tmpMaxAgeMs ?? DEFAULT_TMP_MAX_AGE_MS;

  let removedParts = 0;
  let removedTmpFiles = 0;

  // 1. Bersihkan berkas unggahan sementara (.part) yang terputus di STORAGE_DIR/media/.parts
  const partsDir = safeJoin(storageDir, 'media/.parts');
  if (existsSync(partsDir)) {
    for (const entry of readdirSync(partsDir)) {
      if (!entry.endsWith('.part')) continue;
      const filePath = safeJoinExistingFile(partsDir, entry);
      if (!filePath) continue;
      try {
        const st = statSync(filePath);
        if (now - st.mtimeMs >= partMaxAgeMs) {
          unlinkSync(filePath);
          removedParts += 1;
        }
      } catch {
        // Abaikan jika berkas sedang dipindahkan atau sudah dihapus oleh app
      }
    }
  }

  // 2. Bersihkan berkas sementara tangkapan layar (*.tmp) yang tertinggal di STORAGE_DIR/screenshots
  const screenshotsDir = safeJoin(storageDir, 'screenshots');
  if (existsSync(screenshotsDir)) {
    for (const entry of readdirSync(screenshotsDir)) {
      if (!entry.endsWith('.tmp')) continue;
      const filePath = safeJoinExistingFile(screenshotsDir, entry);
      if (!filePath) continue;
      try {
        const st = statSync(filePath);
        if (now - st.mtimeMs >= tmpMaxAgeMs) {
          unlinkSync(filePath);
          removedTmpFiles += 1;
        }
      } catch {
        // Abaikan jika berkas sudah dihapus/dipindahkan
      }
    }
  }

  return { removedParts, removedTmpFiles };
}

async function main() {
  // SV-15: terapkan umask 077 pada worker
  applySecureProcessUmask();
  const config = loadConfig();
  const intervalMs = Math.max(100, Number(process.env.WORKER_INTERVAL_MS || 60_000));

  console.log(`[signage-worker] File maintenance worker started (storage=${config.STORAGE_DIR})`);

  const tick = () => {
    try {
      runFileMaintenance(config.STORAGE_DIR);
    } catch (err) {
      console.warn('[signage-worker] File maintenance warning:', err);
    }
  };

  tick();
  const timer = setInterval(tick, intervalMs);

  const shutdown = (signal: string) => {
    console.log(`[signage-worker] Received ${signal}, shutting down cleanly...`);
    clearInterval(timer);
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const currentFilePath = resolve(fileURLToPath(import.meta.url));
const entryArgPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryArgPath === currentFilePath) {
  main();
}
