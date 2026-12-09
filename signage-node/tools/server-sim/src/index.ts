import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLOCK_SKEW_TOLERANCE_SECONDS,
  signManifestObject,
  signCommandObject,
  hashSha256Hex,
  type AuthErrorBody,
  type AuthErrorCode,
  type HealthzResponse,
  type Manifest,
  type SigningKeyInfo
} from '@signage/protocol';

export type SimFaultMode =
  | 'none'
  | 'clock_skew'
  | 'device_not_found'
  | 'device_revoked'
  | 'nonce_reused'
  | 'device_not_paired'
  | 'invalid_token'
  | 'bad_signature'
  | 'bad_request_auth';

export const VALID_SIM_FAULTS: ReadonlySet<SimFaultMode> = new Set<SimFaultMode>([
  'none',
  'clock_skew',
  'device_not_found',
  'device_revoked',
  'nonce_reused',
  'device_not_paired',
  'invalid_token',
  'bad_signature',
  'bad_request_auth'
]);

export interface SimOptions {
  port?: number;
  host?: string;
  mode?: 'normal' | 'bad_signature' | 'clock_skew' | 'block_ws';
  fault?: SimFaultMode;
  clockOffsetMs?: number;
  faultOnce?: boolean;
}

export interface ParsedSimCliArgs {
  port: number;
  host: string;
  fault: SimFaultMode;
}

export function parseServerSimArgs(argv: string[]): ParsedSimCliArgs {
  let port = 4000;
  let host = '127.0.0.1';
  let fault: SimFaultMode = 'none';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fault' || arg.startsWith('--fault=')) {
      const value = arg.includes('=') ? arg.slice('--fault='.length) : argv[++i];
      if (!value || !VALID_SIM_FAULTS.has(value as SimFaultMode)) {
        throw new Error(
          `Invalid --fault value "${value ?? ''}". Valid values: ${Array.from(VALID_SIM_FAULTS).join(', ')}`
        );
      }
      fault = value as SimFaultMode;
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const rawPort = arg.includes('=') ? arg.slice('--port='.length) : argv[++i];
      const parsed = Number.parseInt(String(rawPort), 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value "${rawPort ?? ''}"`);
      }
      port = parsed;
    } else if (arg === '--host' || arg.startsWith('--host=')) {
      const rawHost = arg.includes('=') ? arg.slice('--host='.length) : argv[++i];
      if (!rawHost) {
        throw new Error('Missing value for --host');
      }
      host = rawHost;
    }
  }

  return { port, host, fault };
}

export function createServerSim(options: SimOptions = {}) {
  const {
    mode = 'normal',
    clockOffsetMs,
    faultOnce = false
  } = options;

  let activeFault: SimFaultMode =
    options.fault ?? (mode === 'clock_skew' ? 'clock_skew' : 'none');
  let faultFiredCount = 0;
  const seenNonces = new Set<string>();

  const app = Fastify({ logger: false });
  app.register(fastifyCors, { origin: true });
  app.register(fastifyWebsocket);

  // Server ES256 Keys
  const validKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const badKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  const kid = 'sim-key-01';
  const jwk = createPublicKey(validKeys.publicKey).export({ format: 'jwk' });
  const keyInfo: SigningKeyInfo = { kid, jwk };

  let currentManifestVersion = 'sim-manifest-v1';
  let deviceToken = 'sim_dev_token_valid';
  let registeredDeviceId = '';
  let tamperManifest = false;
  const activeSockets = new Map<string, any>();

  // Asset mock cache
  const mockAssetBuffer = Buffer.from('TEST-SIGNAGE-ASSET-CONTENT-DATA');
  const mockAssetSha256 = hashSha256Hex(mockAssetBuffer);

  // Time helper: injects clock offset (+1h default) when fault/mode is clock_skew
  function getServerTime(): number {
    if (typeof clockOffsetMs === 'number') {
      return Date.now() + clockOffsetMs;
    }
    if (activeFault === 'clock_skew' || mode === 'clock_skew') {
      return Date.now() + 60 * 60 * 1000;
    }
    return Date.now();
  }

  function sendAuthFault(
    reply: FastifyReply,
    status: 401 | 404 | 409,
    code: AuthErrorCode,
    error: string
  ) {
    const serverTime = getServerTime();
    reply.header('X-Server-Time', serverTime);
    const body: AuthErrorBody = {
      error,
      code,
      server_time: serverTime
    };
    reply.status(status).send(body);
  }

  function checkPlayerFault(req: FastifyRequest, reply: FastifyReply, isManifestRoute = false): boolean {
    const nowMs = getServerTime();
    reply.header('X-Server-Time', nowMs);

    if (activeFault === 'none') {
      const nonce = typeof req.headers['x-nonce'] === 'string' ? req.headers['x-nonce'] : '';
      if (nonce) {
        if (seenNonces.has(nonce)) {
          sendAuthFault(reply, 409, 'nonce_reused', 'Nonce already used within tolerance window');
          return true;
        }
        seenNonces.add(nonce);
      }
      return false;
    }

    if (faultOnce && faultFiredCount > 0) {
      return false;
    }

    if (activeFault === 'clock_skew') {
      const rawTs = typeof req.headers['x-ts'] === 'string' ? req.headers['x-ts'].trim() : '';
      const tsSec = /^\d+$/.test(rawTs) ? Number.parseInt(rawTs, 10) : NaN;
      const serverSec = Math.floor(nowMs / 1000);
      if (!Number.isSafeInteger(tsSec) || Math.abs(serverSec - tsSec) > CLOCK_SKEW_TOLERANCE_SECONDS) {
        faultFiredCount += 1;
        sendAuthFault(reply, 401, 'clock_skew', 'Timestamp outside clock skew tolerance (±5m)');
        return true;
      }
      return false;
    }

    if (activeFault === 'device_not_found') {
      faultFiredCount += 1;
      sendAuthFault(reply, 401, 'device_not_found', 'Device not found');
      return true;
    }

    if (activeFault === 'device_revoked') {
      faultFiredCount += 1;
      sendAuthFault(reply, 401, 'device_revoked', 'Device token revoked');
      return true;
    }

    if (activeFault === 'nonce_reused') {
      faultFiredCount += 1;
      sendAuthFault(reply, 409, 'nonce_reused', 'Nonce already used within tolerance window');
      return true;
    }

    if (activeFault === 'device_not_paired') {
      if (isManifestRoute) {
        faultFiredCount += 1;
        sendAuthFault(reply, 404, 'device_not_paired', 'Device not paired to any active screen');
        return true;
      }
      return false;
    }

    if (activeFault === 'invalid_token') {
      faultFiredCount += 1;
      sendAuthFault(reply, 401, 'invalid_token', 'Invalid device token');
      return true;
    }

    if (activeFault === 'bad_signature') {
      faultFiredCount += 1;
      sendAuthFault(reply, 401, 'bad_signature', 'Invalid cryptographic signature');
      return true;
    }

    if (activeFault === 'bad_request_auth') {
      faultFiredCount += 1;
      sendAuthFault(reply, 401, 'bad_request_auth', 'Missing required device authentication headers');
      return true;
    }

    return false;
  }

  // Healthz endpoint for unauthenticated clock bootstrap (Kontrak §11)
  app.get('/healthz', async (_req, reply) => {
    const timestamp = getServerTime();
    reply.header('X-Server-Time', timestamp);
    const body: HealthzResponse = {
      status: 'pass',
      timestamp,
      database: 'connected'
    };
    return body;
  });

  // Root Homepage / Diagnostic status
  app.get('/', async (_req, reply) => {
    reply.type('text/html; charset=utf-8').send(`
      <!DOCTYPE html>
      <html lang="id">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Digital Signage Server Simulator</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
            .card { background: #1e293b; padding: 2.5rem; border-radius: 8px; border: 1px solid #334155; text-align: center; max-width: 520px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.5); }
            h1 { color: #38bdf8; margin-bottom: 0.8rem; font-size: 1.5rem; }
            .badge { background: #22c55e; color: #0f172a; padding: 0.2rem 0.6rem; border-radius: 4px; font-weight: bold; font-size: 0.8rem; vertical-align: middle; }
            p { color: #94a3b8; line-height: 1.5; margin-bottom: 1.2rem; }
            .list { text-align: left; background: #0f172a; padding: 1rem; border-radius: 4px; border: 1px solid #334155; font-family: monospace; font-size: 0.85rem; color: #38bdf8; margin-bottom: 1.2rem; }
            .list div { margin: 0.3rem 0; }
            a { color: #38bdf8; text-decoration: none; font-weight: bold; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>Server Simulator Aktif <span class="badge">ONLINE</span></h1>
            <p>Digital Signage Server Simulator (fault: ${activeFault}) untuk pengujian Player Core.</p>
            <div class="list">
              <div>• GET  /healthz</div>
              <div>• POST /api/v1/player/register</div>
              <div>• GET  /api/v1/player/pairing/:device_id</div>
              <div>• GET  /api/v1/player/manifest</div>
              <div>• GET  /api/v1/player/assets/:id</div>
              <div>• WS   /ws/player</div>
            </div>
            <p>Untuk menjalankan player layar, buka Web Player di:<br><a href="http://127.0.0.1:5174" target="_blank">http://127.0.0.1:5174</a></p>
          </div>
        </body>
      </html>
    `);
  });

  // Register
  app.post('/api/v1/player/register', async (_req, reply) => {
    registeredDeviceId = 'dev-sim-1234';
    reply.header('X-Server-Time', getServerTime());
    return {
      device_id: registeredDeviceId,
      pairing_code: 'SIM12345',
      qr_token: 'qr-sim-token',
      poll_token: 'poll-sim-token',
      expires_in: 900
    };
  });

  // Pairing Poll
  app.get('/api/v1/player/pairing/:device_id', async (_req, reply) => {
    reply.header('X-Server-Time', getServerTime());
    return {
      status: 'paired',
      device_token: deviceToken,
      server_signing_keys: [keyInfo]
    };
  });

  // Manifest
  app.get('/api/v1/player/manifest', async (req, reply) => {
    if (checkPlayerFault(req, reply, true)) return;

    const etag = `W/"${currentManifestVersion}"`;
    if (req.headers['if-none-match'] === etag) {
      reply.status(304).send();
      return;
    }

    const unsignedManifest: Omit<Manifest, 'sig'> = {
      version: currentManifestVersion,
      screen: {
        name: 'Simulated Screen 01',
        orientation: 'landscape',
        timezone: 'Asia/Jakarta'
      },
      root: 'root-item',
      items: {
        'root-item': {
          id: 'root-item',
          type: 'playlist',
          priority: 0,
          children: ['asset-item-1']
        },
        'asset-item-1': {
          id: 'asset-item-1',
          type: 'image',
          priority: 0,
          duration: 15,
          asset_id: 'asset-sim-01'
        }
      },
      assets: {
        'asset-sim-01': {
          url: '/api/v1/player/assets/asset-sim-01',
          size: mockAssetBuffer.length,
          sha256: mockAssetSha256,
          mime: 'image/png'
        }
      },
      pin_verifier: {
        alg: 'pbkdf2-sha256',
        iter: 600000,
        salt: 'sim-salt',
        hash: 'sim-hash'
      },
      policy: {
        domain_allowlist: ['*'],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 90,
        free_space_min: '5GB'
      },
      keys: [keyInfo]
    };

    const signingKey = mode === 'bad_signature' ? badKeys.privateKey : validKeys.privateKey;
    const signed = signManifestObject(signingKey, unsignedManifest, kid);
    if (tamperManifest) {
      // N0-9 / T-25: modifikasi 1 karakter payload sesudah penandatanganan agar tanda tangan tidak cocok
      signed.screen = { ...signed.screen, name: `${signed.screen.name}!` };
    }

    reply.header('ETag', etag);
    return signed;
  });

  // Asset stream
  app.get('/api/v1/player/assets/:id', async (req, reply) => {
    if (checkPlayerFault(req, reply)) return;
    reply.header('Content-Type', 'image/png');
    reply.header('Accept-Ranges', 'bytes');
    reply.header('ETag', `"${mockAssetSha256}"`);
    return reply.send(mockAssetBuffer);
  });

  // Telemetry status / events
  app.post('/api/v1/player/status', async (req, reply) => {
    if (checkPlayerFault(req, reply)) return;
    return { ok: true };
  });

  app.post('/api/v1/player/events', async (req, reply) => {
    if (checkPlayerFault(req, reply)) return;
    return { ok: true };
  });

  // WebSocket
  app.register(async (wsApp) => {
    wsApp.get('/ws/player', { websocket: true }, (connection: any) => {
      const socket = connection.socket || connection;

      if (mode === 'block_ws') {
        socket.close(1008, 'Simulated WS Blocked');
        return;
      }

      let boundDeviceId: string | null = null;
      socket.on('close', () => {
        if (boundDeviceId && activeSockets.get(boundDeviceId) === socket) {
          activeSockets.delete(boundDeviceId);
        }
      });

      socket.on('message', (data: any) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.t === 'hello') {
            if (activeFault === 'device_revoked') {
              socket.send(
                JSON.stringify({
                  v: 1,
                  t: 'bye',
                  id: 'bye-sim',
                  ts: getServerTime(),
                  p: { reason: 'revoked' }
                })
              );
              socket.close(1008, 'device_revoked');
              return;
            }
            if (activeFault === 'device_not_found') {
              socket.close(1008, 'device_not_found');
              return;
            }
            const devId = typeof msg.p?.device_id === 'string' && msg.p.device_id ? msg.p.device_id : 'sim-default';
            const existing = activeSockets.get(devId);
            if (existing && existing !== socket) {
              try {
                existing.close(4000, 'replaced');
              } catch {
                // abaikan
              }
            }
            boundDeviceId = devId;
            activeSockets.set(devId, socket);
            socket.send(
              JSON.stringify({
                v: 1,
                t: 'welcome',
                id: 'w-sim',
                ts: getServerTime(),
                p: {
                  server_time: getServerTime(),
                  heartbeat_s: 30,
                  manifest_version: currentManifestVersion
                }
              })
            );
          } else if (msg.t === 'heartbeat') {
            socket.send(
              JSON.stringify({
                v: 1,
                t: 'ack',
                id: msg.id,
                ts: getServerTime(),
                p: {
                  server_time: getServerTime(),
                  manifest_version: currentManifestVersion,
                  cmd_pending: false
                }
              })
            );
          }
        } catch {
          // ignore
        }
      });
    });
  });

  return {
    app,
    validPublicKeyPem: validKeys.publicKey,
    keyInfo,
    setFault: (fault: SimFaultMode) => {
      activeFault = fault;
      faultFiredCount = 0;
    },
    getFault: () => activeFault,
    setManifestVersion: (v: string) => {
      currentManifestVersion = v;
    },
    setTamperManifest: (enabled: boolean) => {
      tamperManifest = enabled;
    },
    getActiveSocket: (deviceId: string) => activeSockets.get(deviceId),
    broadcastManifestChanged: (newVersion: string) => {
      currentManifestVersion = newVersion;
      const msg = JSON.stringify({
        v: 1,
        t: 'manifest.changed',
        id: `mc-${Date.now()}`,
        ts: getServerTime(),
        p: { version: newVersion }
      });
      for (const ws of activeSockets.values()) {
        if (ws.readyState === 1) {
          ws.send(msg);
        }
      }
    },
    sendTestCommand: (wsClient: any, cmd: string, params: Record<string, any> = {}) => {
      const signingKey = mode === 'bad_signature' ? badKeys.privateKey : validKeys.privateKey;
      const signed = signCommandObject(signingKey, { cmd, ...params }, kid);
      wsClient.send(
        JSON.stringify({
          v: 1,
          t: cmd,
          id: `cmd-${Date.now()}`,
          ts: getServerTime(),
          p: signed
        })
      );
    }
  };
}

const currentFilePath = fileURLToPath(import.meta.url);
const entryArgPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryArgPath === currentFilePath) {
  const cli = parseServerSimArgs(process.argv.slice(2));
  const sim = createServerSim({ port: cli.port, host: cli.host, fault: cli.fault });
  sim.app.listen({ port: cli.port, host: cli.host }, (err) => {
    if (err) {
      console.error('[server-sim] Failed to listen:', err);
      process.exit(1);
    }
    console.log(`[server-sim] Running on http://${cli.host}:${cli.port} (fault=${cli.fault})`);
  });

  const shutdown = async (signal: string) => {
    console.log(`\n[server-sim] Menerima sinyal ${signal}, menghentikan simulator...`);
    await sim.app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
