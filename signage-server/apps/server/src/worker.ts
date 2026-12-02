import { loadConfig } from './config/index.js';
import { Database } from './db/database.js';
import { applySecureProcessUmask } from './security/secrets.js';
import { OFFLINE_THRESHOLD_SECONDS } from '@signage/protocol';

async function main() {
  // SV-15: terapkan umask 077 pada worker
  applySecureProcessUmask();
  const config = loadConfig();
  const db = new Database(config.STORAGE_DIR);
  console.log(`[signage-worker] Maintenance worker started (storage=${config.STORAGE_DIR})`);

  const runMaintenance = () => {
    const now = Date.now();
    // 1. Clean expired nonces
    db.cleanExpiredNonces();

    // 2. Mark stale screens offline if no heartbeat > 90s
    const cutoff = now - OFFLINE_THRESHOLD_SECONDS * 1000;
    for (const screen of db.listScreens()) {
      if (
        (screen.status === 'playing' || screen.status === 'locked') &&
        screen.last_heartbeat_at &&
        screen.last_heartbeat_at < cutoff
      ) {
        screen.status = 'offline';
        db.saveScreen(screen);
      }
    }
  };

  runMaintenance();
  const timer = setInterval(runMaintenance, 60_000);

  const shutdown = (signal: string) => {
    console.log(`[signage-worker] Received ${signal}, shutting down cleanly...`);
    clearInterval(timer);
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
