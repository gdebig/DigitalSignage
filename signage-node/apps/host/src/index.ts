import { resolve } from 'node:path';
import { createHostServer } from './server.js';
import { sendSdNotify } from './sd-notify.js';
import { assertLoopbackHost, LOOPBACK_HOST } from './security.js';

function parseCliArgs(argv: string[]): { host: string; port: number } {
  let host = process.env.SIGNAGE_HOST || LOOPBACK_HOST;
  let port = Number.parseInt(process.env.SIGNAGE_PORT || '5174', 10);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith('--port=')) {
      port = Number.parseInt(arg.slice('--port='.length), 10);
    }
  }

  return {
    host: assertLoopbackHost(host),
    port: Number.isFinite(port) && port >= 0 && port <= 65535 ? port : 5174
  };
}

async function main() {
  const { host, port } = parseCliArgs(process.argv.slice(2));
  const stateDir = resolve(process.env.SIGNAGE_STATE_DIR || '/var/lib/signage');
  const webDistDir = process.env.SIGNAGE_WEB_DIST ? resolve(process.env.SIGNAGE_WEB_DIST) : undefined;

  const instance = createHostServer({ host, port, stateDir, webDistDir });
  const bound = await instance.start();

  console.log(`[signage-host] Listening on http://${bound.host}:${bound.port} (state: ${stateDir})`);
  await sendSdNotify('READY=1');

  const shutdown = async () => {
    await sendSdNotify('STOPPING=1');
    await instance.stop();
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

void main().catch((err) => {
  console.error('[signage-host] Fatal startup error:', err);
  process.exit(1);
});
