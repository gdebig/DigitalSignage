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
    if (config.HOST === '127.0.0.1' || config.HOST === 'localhost') {
      console.log(
        `[signage-server] Catatan: hanya menerima koneksi lokal (${config.HOST}). Untuk akses lewat IP LAN, atur HOST=0.0.0.0 di .env.`
      );
    } else if (!config.SECURE_CONNECTION && !config.ALLOW_INSECURE_DEV_COOKIE) {
      console.log(
        `[signage-server] Catatan: agar login CMS berfungsi melalui http://<IP-LAN>:${config.PORT} tanpa HTTPS, atur ALLOW_INSECURE_DEV_COOKIE=true di .env.`
      );
    }
    console.log(`[signage-server] Root CA Fingerprint: ${config.ROOT_CA_FINGERPRINT || '(tidak diatur / mode LAN HTTP)'}`);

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
