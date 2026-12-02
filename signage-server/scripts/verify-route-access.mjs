import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../apps/server/dist/app.js';
import { loadConfig } from '../apps/server/dist/config/index.js';

/**
 * Build-time gate (SV-01 / SK0-1):
 * Memastikan seluruh rute yang terdaftar pada Fastify memiliki entri pada tabel ROUTE_ACCESS.
 * Jika ada rute yang belum terdaftar (atau entri usang), proses build gagal (exit code 1).
 */
async function main() {
  const tempDir = mkdtempSync(join(tmpdir(), 'signage-verify-routes-'));
  const config = loadConfig({
    PORT: '0',
    NODE_ENV: 'test',
    STORAGE_DIR: tempDir,
    COOKIE_SECRET: 'verify-route-access-build-gate-secret-32chars'
  });

  const app = buildApp(config);
  try {
    await app.ready();
    app.assertAllRoutesRegistered();
    console.log(`[SK0-1 Build Gate] OK — ${app.registeredRoutes.size} routes verified in ROUTE_ACCESS.`);
  } finally {
    app.realtimeService.close();
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[SK0-1 Build Gate] FAILED:', err.message || err);
  process.exit(1);
});
