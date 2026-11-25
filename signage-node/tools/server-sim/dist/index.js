import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { signManifestObject, signCommandObject, hashSha256Hex } from '@signage/protocol';
export function createServerSim(options = {}) {
    const { port = 4000, mode = 'normal' } = options;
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
    const keyInfo = { kid, jwk };
    let currentManifestVersion = 'sim-manifest-v1';
    let deviceToken = 'sim_dev_token_valid';
    let registeredDeviceId = '';
    // Asset mock cache
    const mockAssetBuffer = Buffer.from('TEST-SIGNAGE-ASSET-CONTENT-DATA');
    const mockAssetSha256 = hashSha256Hex(mockAssetBuffer);
    // Time helper (injects 10m skew if mode === 'clock_skew')
    function getServerTime() {
        if (mode === 'clock_skew') {
            return Date.now() + 10 * 60 * 1000;
        }
        return Date.now();
    }
    // Root Homepage / Diagnostic status
    app.get('/', async (req, reply) => {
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
            <p>Digital Signage Server Simulator berjalan di port 4000 untuk pengujian Player Core.</p>
            <div class="list">
              <div>• POST /api/v1/player/register</div>
              <div>• GET  /api/v1/player/pairing/:device_id</div>
              <div>• GET  /api/v1/player/manifest</div>
              <div>• GET  /api/v1/player/assets/:id</div>
              <div>• WS   /ws/player</div>
            </div>
            <p>Untuk menjalankan player layar, buka Web Player di:<br><a href="http://localhost:5174" target="_blank">http://localhost:5174</a></p>
          </div>
        </body>
      </html>
    `);
    });
    // Register
    app.post('/api/v1/player/register', async (req, reply) => {
        registeredDeviceId = 'dev-sim-1234';
        reply.header('X-Server-Time', getServerTime());
        return {
            device_id: registeredDeviceId,
            pairing_code: 'SIM123',
            qr_token: 'qr-sim-token',
            poll_token: 'poll-sim-token',
            expires_in: 900
        };
    });
    // Pairing Poll
    app.get('/api/v1/player/pairing/:device_id', async (req, reply) => {
        reply.header('X-Server-Time', getServerTime());
        return {
            status: 'paired',
            device_token: deviceToken,
            server_signing_keys: [keyInfo]
        };
    });
    // Manifest
    app.get('/api/v1/player/manifest', async (req, reply) => {
        reply.header('X-Server-Time', getServerTime());
        const etag = `W/"${currentManifestVersion}"`;
        if (req.headers['if-none-match'] === etag) {
            reply.status(304).send();
            return;
        }
        const unsignedManifest = {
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
        reply.header('ETag', etag);
        return signed;
    });
    // Asset stream
    app.get('/api/v1/player/assets/:id', async (req, reply) => {
        reply.header('X-Server-Time', getServerTime());
        reply.header('Content-Type', 'image/png');
        reply.header('ETag', `"${mockAssetSha256}"`);
        return reply.send(mockAssetBuffer);
    });
    // Telemetry status / events
    app.post('/api/v1/player/status', async (req, reply) => {
        reply.header('X-Server-Time', getServerTime());
        return { ok: true };
    });
    app.post('/api/v1/player/events', async (req, reply) => {
        reply.header('X-Server-Time', getServerTime());
        return { ok: true };
    });
    // WebSocket
    app.register(async (wsApp) => {
        wsApp.get('/ws/player', { websocket: true }, (connection) => {
            const socket = connection.socket || connection;
            if (mode === 'block_ws') {
                socket.close(1008, 'Simulated WS Blocked');
                return;
            }
            socket.on('message', (data) => {
                try {
                    const msg = JSON.parse(data.toString());
                    if (msg.t === 'hello') {
                        socket.send(JSON.stringify({
                            v: 1,
                            t: 'welcome',
                            id: 'w-sim',
                            ts: getServerTime(),
                            p: {
                                server_time: getServerTime(),
                                heartbeat_s: 30,
                                manifest_version: currentManifestVersion
                            }
                        }));
                    }
                    else if (msg.t === 'heartbeat') {
                        socket.send(JSON.stringify({
                            v: 1,
                            t: 'ack',
                            id: msg.id,
                            ts: getServerTime(),
                            p: {
                                server_time: getServerTime(),
                                manifest_version: currentManifestVersion,
                                cmd_pending: false
                            }
                        }));
                    }
                }
                catch {
                    // ignore
                }
            });
        });
    });
    return {
        app,
        validPublicKeyPem: validKeys.publicKey,
        setManifestVersion: (v) => {
            currentManifestVersion = v;
        },
        sendTestCommand: (wsClient, cmd, params = {}) => {
            const signingKey = mode === 'bad_signature' ? badKeys.privateKey : validKeys.privateKey;
            const signed = signCommandObject(signingKey, { cmd, ...params }, kid);
            wsClient.send(JSON.stringify({
                v: 1,
                t: cmd,
                id: `cmd-${Date.now()}`,
                ts: getServerTime(),
                p: signed
            }));
        }
    };
}
if (process.argv[1]?.endsWith('server-sim/dist/index.js')) {
    const sim = createServerSim({ port: 4000 });
    sim.app.listen({ port: 4000, host: '0.0.0.0' }, () => {
        console.log('[server-sim] Running on http://localhost:4000');
    });
    const shutdown = async (signal) => {
        console.log(`\n[server-sim] Menerima sinyal ${signal}, menghentikan simulator...`);
        await sim.app.close();
        process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}
//# sourceMappingURL=index.js.map