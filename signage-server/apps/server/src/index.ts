import { buildApp } from './app.js';
import { loadConfig } from './config/index.js';
import { applySecureProcessUmask } from './security/secrets.js';

async function main() {
  // SV-15: terapkan umask 077 sebelum menyentuh berkas/direktori penyimpanan
  applySecureProcessUmask();
  const config = loadConfig();
  const app = buildApp(config);

  try {
    await app.listen({ port: config.PORT, host: config.HOST });
    console.log(`[signage-server] Server listening on http://${config.HOST}:${config.PORT}`);
    console.log(`[signage-server] Root CA Fingerprint: ${config.ROOT_CA_FINGERPRINT}`);

    const shutdown = async (signal: string) => {
      console.log(`\n[signage-server] Menerima sinyal ${signal}, menghentikan server secara bersih...`);
      try {
        (app as any).realtimeService.close();
        // S0-2: flush atomik terakhir sebelum proses berhenti
        (app as any).db.flush();
        await app.close();
        console.log('[signage-server] Server berhasil dihentikan.');
        process.exit(0);
      } catch (err) {
        console.error('[signage-server] Error saat menghentikan server:', err);
        process.exit(1);
      }
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (err) {
    console.error('[signage-server] Failed to start server:', err);
    process.exit(1);
  }
}

main();
