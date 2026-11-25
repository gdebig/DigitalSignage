import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyWebsocket from '@fastify/websocket';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from './db/database.js';
import { AuthService } from './auth/service.js';
import { KeyService } from './keys/service.js';
import { PairingService } from './pairing/service.js';
import { ManifestService } from './manifest/service.js';
import { RealtimeService } from './realtime/service.js';
import { MediaService } from './media/service.js';
import { UpdatesService } from './updates/service.js';
import { OpsService } from './ops/service.js';
import { createDeviceAuthMiddleware } from './device-auth/middleware.js';
import { pairingRegisterRequestSchema } from '@signage/protocol';
export function buildApp(config) {
    const app = Fastify({
        logger: false,
        trustProxy: true,
        bodyLimit: 50 * 1024 * 1024
    });
    // Services
    const db = new Database(config.STORAGE_DIR);
    const authService = new AuthService(db);
    const keyService = new KeyService();
    const pairingService = new PairingService(db, keyService);
    const manifestService = new ManifestService(db, keyService);
    const realtimeService = new RealtimeService(db, keyService, manifestService);
    const mediaService = new MediaService(db, config.STORAGE_DIR);
    const updatesService = new UpdatesService(config.RELEASE_SIGNING_KEY);
    const opsService = new OpsService(db);
    // Initialize initial admin user
    const initialAdmin = db.getUserByUsername(config.ADMIN_INITIAL_USERNAME);
    if (!initialAdmin) {
        db.saveUser({
            id: 'usr-admin-01',
            username: config.ADMIN_INITIAL_USERNAME,
            password_hash: authService.hashPassword(config.ADMIN_INITIAL_PASSWORD),
            role: 'admin',
            totp_enabled: false,
            created_at: Date.now()
        });
    }
    // Register plugins
    app.register(fastifyCors, {
        origin: true,
        credentials: true
    });
    app.register(fastifyCookie, {
        secret: config.COOKIE_SECRET
    });
    app.register(fastifyMultipart, {
        limits: {
            fileSize: 1024 * 1024 * 1024 // 1 GB max
        }
    });
    app.register(fastifyWebsocket);
    // Allow empty body on application/json requests without throwing 400 Bad Request
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
        const str = typeof body === 'string' ? body : (body ? body.toString('utf-8') : '');
        if (!str || str.trim() === '') {
            done(null, {});
            return;
        }
        try {
            const json = JSON.parse(str);
            done(null, json);
        }
        catch (err) {
            err.statusCode = 400;
            done(err, undefined);
        }
    });
    // Expose services on app for tests
    app.db = db;
    app.authService = authService;
    app.keyService = keyService;
    app.manifestService = manifestService;
    app.realtimeService = realtimeService;
    app.mediaService = mediaService;
    const deviceAuthMiddleware = createDeviceAuthMiddleware(db);
    // Helper to locate compiled CMS SPA dist directory
    const candidateCmsPaths = [
        fileURLToPath(new URL('../../cms/dist', import.meta.url)),
        join(process.cwd(), 'signage-server/apps/cms/dist'),
        join(process.cwd(), 'apps/cms/dist'),
        join(process.cwd(), '../cms/dist'),
        join(process.cwd(), 'cms/dist')
    ];
    let cmsDistPath = null;
    for (const p of candidateCmsPaths) {
        if (existsSync(join(p, 'index.html'))) {
            cmsDistPath = p;
            break;
        }
    }
    // 1. Root & CMS SPA Static Routes
    app.get('/', async (req, reply) => {
        if (cmsDistPath && existsSync(join(cmsDistPath, 'index.html'))) {
            const html = readFileSync(join(cmsDistPath, 'index.html'), 'utf8');
            return reply.type('text/html; charset=utf-8').send(html);
        }
        return reply.type('text/html; charset=utf-8').send(`
      <!DOCTYPE html>
      <html lang="id">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Digital Signage Server</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
            .card { background: #1e293b; padding: 2.5rem; border-radius: 8px; border: 1px solid #334155; text-align: center; max-width: 480px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.5); }
            h1 { color: #38bdf8; margin-bottom: 1rem; font-size: 1.6rem; }
            p { color: #94a3b8; line-height: 1.6; margin-bottom: 1.5rem; }
            .btn { display: inline-block; padding: 0.6rem 1.2rem; background: #38bdf8; color: #0f172a; border-radius: 4px; text-decoration: none; font-weight: bold; margin: 0.25rem; }
            .btn-secondary { background: #334155; color: #fff; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>Digital Signage Server Aktif</h1>
            <p>Layanan API dan WebSocket berjalan normal pada port 3000.</p>
            <div>
              <a href="/healthz" class="btn btn-secondary">Status Sistem</a>
              <a href="/metrics" class="btn btn-secondary">Metrik</a>
            </div>
          </div>
        </body>
      </html>
    `);
    });
    // Serve compiled CMS static assets (/assets/*)
    app.get('/assets/*', async (req, reply) => {
        if (cmsDistPath) {
            const assetFile = req.params['*'];
            const filePath = join(cmsDistPath, 'assets', assetFile);
            if (existsSync(filePath)) {
                const ext = filePath.split('.').pop() || '';
                const mimeTypes = {
                    js: 'application/javascript; charset=utf-8',
                    css: 'text/css; charset=utf-8',
                    svg: 'image/svg+xml',
                    png: 'image/png',
                    jpg: 'image/jpeg',
                    woff2: 'font/woff2'
                };
                const mime = mimeTypes[ext] || 'application/octet-stream';
                const content = readFileSync(filePath);
                return reply.type(mime).send(content);
            }
        }
        return reply.status(404).send({ error: 'Asset not found' });
    });
    // Favicon
    app.get('/favicon.ico', async (req, reply) => {
        if (cmsDistPath && existsSync(join(cmsDistPath, 'favicon.ico'))) {
            return reply.type('image/x-icon').send(readFileSync(join(cmsDistPath, 'favicon.ico')));
        }
        return reply.status(204).send();
    });
    // 2. Ops & Monitoring
    app.get('/healthz', async () => opsService.getHealth());
    app.get('/metrics', async () => opsService.getMetrics());
    // 2. Tauri Updates Feed
    app.get('/updates/:platform/latest', async (req, reply) => {
        const { platform } = req.params;
        const update = updatesService.getLatestUpdate(platform);
        if (!update) {
            reply.status(204).send();
            return;
        }
        return update;
    });
    // 3. Auth Endpoints
    app.post('/api/v1/auth/login', async (req, reply) => {
        const { username, password, totp_code } = req.body;
        if (!username || !password) {
            reply.status(400).send({ error: 'Username and password required' });
            return;
        }
        const user = db.getUserByUsername(username);
        if (!user || !authService.verifyPassword(password, user.password_hash)) {
            reply.status(401).send({ error: 'Invalid credentials' });
            return;
        }
        if (user.totp_enabled && user.totp_secret) {
            if (!totp_code || !authService.verifyTotp(user.totp_secret, totp_code)) {
                reply.status(401).send({ error: 'Invalid or missing TOTP code', mfa_required: true });
                return;
            }
        }
        const { session, csrfToken } = authService.createSession(user);
        reply.setCookie('session_id', session.id, {
            path: '/',
            httpOnly: true,
            secure: config.NODE_ENV === 'production',
            sameSite: 'strict'
        });
        db.saveAudit({
            id: randomUUID(),
            user_id: user.id,
            action: 'login',
            target_type: 'user',
            target_id: user.id,
            details: { username: user.username },
            ts: Date.now()
        });
        return {
            user: {
                id: user.id,
                username: user.username,
                role: user.role,
                totp_enabled: user.totp_enabled
            },
            csrf_token: csrfToken
        };
    });
    app.post('/api/v1/auth/logout', async (req, reply) => {
        const sessionId = req.cookies.session_id;
        if (sessionId) {
            db.deleteSession(sessionId);
        }
        reply.clearCookie('session_id');
        return { ok: true };
    });
    app.get('/api/v1/auth/me', async (req, reply) => {
        const sessionId = req.cookies.session_id;
        if (!sessionId) {
            return { user: null };
        }
        const session = db.getSession(sessionId);
        if (!session) {
            reply.clearCookie('session_id');
            return { user: null };
        }
        const user = db.getUserById(session.user_id);
        if (!user) {
            reply.clearCookie('session_id');
            return { user: null };
        }
        return {
            user: {
                id: user.id,
                username: user.username,
                role: user.role,
                totp_enabled: user.totp_enabled
            },
            csrf_token: session.csrf_token
        };
    });
    // 4. Player (Node) Protocol Endpoints
    app.post('/api/v1/player/register', async (req, reply) => {
        const parse = pairingRegisterRequestSchema.safeParse(req.body);
        if (!parse.success) {
            reply.status(400).send({ error: 'Validation failed', details: parse.error.format() });
            return;
        }
        const res = pairingService.register(parse.data);
        reply.status(201).send(res);
    });
    app.get('/api/v1/player/pairing/:device_id', async (req, reply) => {
        const { device_id } = req.params;
        const authHeader = req.headers['authorization'];
        if (!authHeader || !authHeader.startsWith('Poll ')) {
            reply.status(401).send({ error: 'Authorization: Poll <token> required' });
            return;
        }
        const pollToken = authHeader.slice(5).trim();
        const res = await pairingService.pollPairing(device_id, pollToken);
        return res;
    });
    // Authenticated Player REST Routes
    app.register(async (playerRoutes) => {
        playerRoutes.addHook('preHandler', deviceAuthMiddleware);
        // Manifest endpoint with ETag & If-None-Match support
        playerRoutes.get('/api/v1/player/manifest', async (req, reply) => {
            const device = req.device;
            const screen = db.getScreenByDeviceId(device.id);
            if (!screen) {
                reply.status(404).send({ error: 'Device not paired to any active screen' });
                return;
            }
            const { manifest, etag } = manifestService.getManifestForScreen(screen.id);
            const ifNoneMatch = req.headers['if-none-match'];
            if (ifNoneMatch && ifNoneMatch === etag) {
                reply.status(304).send();
                return;
            }
            reply.header('ETag', etag);
            return manifest;
        });
        // Asset streaming endpoint with Range support
        playerRoutes.get('/api/v1/player/assets/:id', async (req, reply) => {
            const { id } = req.params;
            const media = db.getMediaById(id);
            if (!media) {
                reply.status(404).send({ error: 'Asset not found' });
                return;
            }
            const rangeHeader = req.headers['range'];
            const { stream, statusCode, headers } = mediaService.getAssetStream(media, rangeHeader);
            for (const [k, v] of Object.entries(headers)) {
                reply.header(k, v);
            }
            reply.status(statusCode);
            return reply.send(stream);
        });
        // Node status update
        playerRoutes.post('/api/v1/player/status', async (req, reply) => {
            const device = req.device;
            const screen = db.getScreenByDeviceId(device.id);
            const body = req.body;
            if (screen && body.state) {
                screen.status = body.state;
                screen.last_heartbeat_at = Date.now();
                db.saveScreen(screen);
            }
            return { ok: true };
        });
        // Node event delivery
        playerRoutes.post('/api/v1/player/events', async (req, reply) => {
            const device = req.device;
            const body = req.body;
            db.saveEvent({
                id: randomUUID(),
                device_id: device.id,
                kind: body.kind || 'unknown',
                detail: body.detail || {},
                ts: Date.now()
            });
            return { ok: true };
        });
        // Node screenshot / logs upload
        playerRoutes.post('/api/v1/player/uploads', async (req, reply) => {
            const device = req.device;
            const body = req.body;
            if (body && body.type === 'screenshot' && body.data) {
                const screen = db.getScreenByDeviceId(device.id);
                if (screen) {
                    screen.last_screenshot = body.data;
                    screen.last_screenshot_at = body.captured_at || Date.now();
                    db.saveScreen(screen);
                }
            }
            return { ok: true, message: 'Upload received successfully' };
        });
        // Node diagnostic check
        playerRoutes.get('/api/v1/player/check', async (req, reply) => {
            const device = req.device;
            const screen = db.getScreenByDeviceId(device.id);
            return {
                server_time: Date.now(),
                device_id: device.id,
                screen_id: screen?.id || null,
                status: 'healthy'
            };
        });
    });
    // 5. WebSocket Endpoint
    app.register(async (wsRoutes) => {
        wsRoutes.get('/ws/player', { websocket: true }, (connection) => {
            const socket = connection.socket || connection;
            realtimeService.handleConnection(socket);
        });
    });
    // 6. Admin & CMS Endpoints
    app.get('/api/v1/config/fingerprint', async () => {
        return {
            ca_fingerprint: config.ROOT_CA_FINGERPRINT
        };
    });
    const refreshScreenManifests = (screenIdOrAll) => {
        const screensToRefresh = screenIdOrAll
            ? [db.getScreenById(screenIdOrAll)].filter(Boolean)
            : db.listScreens();
        for (const s of screensToRefresh) {
            if (s) {
                manifestService.buildManifestForScreen(s);
                realtimeService.notifyManifestChanged(s.id, `v-${Date.now()}`);
            }
        }
    };
    // Screens CRUD
    app.get('/api/v1/screens', async () => {
        return db.listScreens();
    });
    app.post('/api/v1/screens', async (req) => {
        const body = req.body;
        const screenId = body.id || `screen-${randomUUID().slice(0, 8)}`;
        const screen = {
            id: screenId,
            name: body.name || `Layar ${screenId}`,
            group_id: body.group_id || null,
            group_key: body.group_key || 'general',
            playlist_id: body.playlist_id || null,
            orientation: body.orientation || 'landscape',
            timezone: body.timezone || 'Asia/Jakarta',
            critical: !!body.critical,
            status: 'offline',
            created_at: Date.now()
        };
        db.saveScreen(screen);
        refreshScreenManifests(screen.id);
        return screen;
    });
    app.get('/api/v1/screens/:id', async (req, reply) => {
        const { id } = req.params;
        const screen = db.getScreenById(id);
        if (!screen) {
            reply.status(404).send({ error: 'Screen not found' });
            return;
        }
        return screen;
    });
    app.get('/api/v1/screens/:id/screenshot', async (req, reply) => {
        const { id } = req.params;
        const screen = db.getScreenById(id);
        if (!screen) {
            reply.status(404).send({ error: 'Screen not found' });
            return;
        }
        return {
            screen_id: screen.id,
            screen_name: screen.name,
            screenshot: screen.last_screenshot || null,
            captured_at: screen.last_screenshot_at || null
        };
    });
    app.put('/api/v1/screens/:id', async (req, reply) => {
        const { id } = req.params;
        const screen = db.getScreenById(id);
        if (!screen) {
            reply.status(404).send({ error: 'Screen not found' });
            return;
        }
        const body = req.body;
        if (body.name !== undefined)
            screen.name = body.name;
        if (body.orientation !== undefined)
            screen.orientation = body.orientation;
        if (body.group_id !== undefined)
            screen.group_id = body.group_id || null;
        if (body.playlist_id !== undefined)
            screen.playlist_id = body.playlist_id || null;
        if (body.timezone !== undefined)
            screen.timezone = body.timezone;
        db.saveScreen(screen);
        refreshScreenManifests(screen.id);
        return screen;
    });
    app.delete('/api/v1/screens/:id', async (req, reply) => {
        const { id } = req.params;
        const screen = db.getScreenById(id);
        if (!screen) {
            reply.status(404).send({ error: 'Screen not found' });
            return;
        }
        db.deleteScreen(id);
        return { ok: true, message: `Screen ${id} deleted` };
    });
    // Groups CRUD
    app.get('/api/v1/groups', async () => {
        return db.listGroups();
    });
    app.post('/api/v1/groups', async (req, reply) => {
        const body = req.body;
        if (!body.name || !body.name.trim()) {
            reply.status(400).send({ error: 'Nama kelompok layar wajib diisi' });
            return;
        }
        const group = {
            id: body.id || `group-${randomUUID().slice(0, 8)}`,
            name: body.name.trim(),
            description: body.description || '',
            playlist_id: body.playlist_id || null,
            created_at: Date.now()
        };
        db.saveGroup(group);
        return group;
    });
    app.get('/api/v1/groups/:id', async (req, reply) => {
        const { id } = req.params;
        const group = db.getGroupById(id);
        if (!group) {
            reply.status(404).send({ error: 'Group not found' });
            return;
        }
        return group;
    });
    app.put('/api/v1/groups/:id', async (req, reply) => {
        const { id } = req.params;
        const group = db.getGroupById(id);
        if (!group) {
            reply.status(404).send({ error: 'Group not found' });
            return;
        }
        const body = req.body;
        if (body.name !== undefined)
            group.name = body.name.trim();
        if (body.description !== undefined)
            group.description = body.description;
        if (body.playlist_id !== undefined)
            group.playlist_id = body.playlist_id || null;
        db.saveGroup(group);
        // Refresh manifests of screens in this group
        for (const s of db.listScreens()) {
            if (s.group_id === id) {
                refreshScreenManifests(s.id);
            }
        }
        return group;
    });
    app.delete('/api/v1/groups/:id', async (req, reply) => {
        const { id } = req.params;
        const group = db.getGroupById(id);
        if (!group) {
            reply.status(404).send({ error: 'Group not found' });
            return;
        }
        db.deleteGroup(id);
        refreshScreenManifests();
        return { ok: true, message: `Group ${id} deleted` };
    });
    // Reload all screens in a group
    app.post('/api/v1/groups/:id/reload', async (req, reply) => {
        const { id } = req.params;
        const group = db.getGroupById(id);
        if (!group) {
            reply.status(404).send({ error: 'Group not found' });
            return;
        }
        const screens = db.listScreens().filter((s) => s.group_id === id);
        let sentCount = 0;
        for (const screen of screens) {
            if (screen.device_id) {
                const sent = realtimeService.sendCommand(screen.id, 'cmd.reload');
                if (sent)
                    sentCount++;
            }
        }
        return {
            ok: true,
            group_id: id,
            total_screens: screens.length,
            sent_count: sentCount
        };
    });
    // Playlists CRUD
    app.get('/api/v1/playlists', async () => {
        return db.listPlaylists();
    });
    app.post('/api/v1/playlists', async (req, reply) => {
        const body = req.body;
        if (!body.name || !body.name.trim()) {
            reply.status(400).send({ error: 'Nama playlist wajib diisi' });
            return;
        }
        const playlist = {
            id: body.id || `playlist-${randomUUID().slice(0, 8)}`,
            name: body.name.trim(),
            description: body.description || '',
            items: Array.isArray(body.items) ? body.items : [],
            created_at: Date.now(),
            updated_at: Date.now()
        };
        db.savePlaylist(playlist);
        refreshScreenManifests();
        return playlist;
    });
    app.get('/api/v1/playlists/:id', async (req, reply) => {
        const { id } = req.params;
        const playlist = db.getPlaylistById(id);
        if (!playlist) {
            reply.status(404).send({ error: 'Playlist not found' });
            return;
        }
        return playlist;
    });
    app.put('/api/v1/playlists/:id', async (req, reply) => {
        const { id } = req.params;
        const playlist = db.getPlaylistById(id);
        if (!playlist) {
            reply.status(404).send({ error: 'Playlist not found' });
            return;
        }
        const body = req.body;
        if (body.name !== undefined)
            playlist.name = body.name.trim();
        if (body.description !== undefined)
            playlist.description = body.description;
        if (body.items !== undefined && Array.isArray(body.items))
            playlist.items = body.items;
        playlist.updated_at = Date.now();
        db.savePlaylist(playlist);
        refreshScreenManifests();
        return playlist;
    });
    app.delete('/api/v1/playlists/:id', async (req, reply) => {
        const { id } = req.params;
        const playlist = db.getPlaylistById(id);
        if (!playlist) {
            reply.status(404).send({ error: 'Playlist not found' });
            return;
        }
        db.deletePlaylist(id);
        refreshScreenManifests();
        return { ok: true, message: `Playlist ${id} deleted` };
    });
    app.post('/api/v1/screens/:id/pair', async (req, reply) => {
        const { id } = req.params;
        const { code } = req.body;
        if (!code) {
            reply.status(400).send({ error: 'Pairing code required' });
            return;
        }
        const res = pairingService.pairWithCodeOrToken(id, code);
        if (!res.success) {
            reply.status(400).send({ error: res.error });
            return;
        }
        refreshScreenManifests(id);
        return { ok: true, message: 'Screen paired successfully' };
    });
    app.post('/api/v1/screens/:id/unpair', async (req, reply) => {
        const { id } = req.params;
        const screen = db.getScreenById(id);
        if (!screen) {
            reply.status(404).send({ error: 'Screen not found' });
            return;
        }
        if (screen.device_id) {
            pairingService.revokeDevice(screen.device_id);
        }
        screen.device_id = null;
        screen.status = 'offline';
        db.saveScreen(screen);
        refreshScreenManifests(id);
        return { ok: true, message: 'Screen unpaired successfully' };
    });
    app.post('/api/v1/screens/:id/commands', async (req, reply) => {
        const { id } = req.params;
        const { cmd, params } = req.body;
        if (!cmd) {
            reply.status(400).send({ error: 'Command required' });
            return;
        }
        const screen = db.getScreenById(id);
        if (!screen) {
            reply.status(404).send({ error: 'Screen not found' });
            return;
        }
        if (!screen.device_id) {
            reply.status(400).send({ error: 'Layar belum dipasangkan dengan perangkat player' });
            return;
        }
        const sent = realtimeService.sendCommand(id, cmd, params || {});
        return { ok: true, sent, screen_status: screen.status };
    });
    app.get('/api/v1/media', async () => {
        return db.listMedia();
    });
    app.post('/api/v1/media/upload', async (req, reply) => {
        const data = await req.file();
        if (!data) {
            reply.status(400).send({ error: 'No file uploaded' });
            return;
        }
        const buffer = await data.toBuffer();
        const media = mediaService.saveUploadedBuffer(data.filename, buffer, data.mimetype);
        // Refresh all screen manifests to immediately include new media
        refreshScreenManifests();
        return media;
    });
    app.delete('/api/v1/media/:id', async (req, reply) => {
        const { id } = req.params;
        const media = db.getMediaById(id);
        if (!media) {
            reply.status(404).send({ error: 'Media not found' });
            return;
        }
        db.deleteMedia(id);
        refreshScreenManifests();
        return { ok: true, message: `Media ${id} deleted` };
    });
    app.get('/api/v1/audit', async () => {
        return db.listAudit();
    });
    app.get('/api/v1/proofofplay', async () => {
        return db.listProofOfPlay();
    });
    app.setNotFoundHandler((req, reply) => {
        const accept = req.headers.accept || '';
        if (!req.url.startsWith('/api/') && accept.includes('text/html') && cmsDistPath && existsSync(join(cmsDistPath, 'index.html'))) {
            const html = readFileSync(join(cmsDistPath, 'index.html'), 'utf8');
            return reply.type('text/html; charset=utf-8').send(html);
        }
        return reply.status(404).send({
            message: `Route ${req.method}:${req.url} not found`,
            error: 'Not Found',
            statusCode: 404
        });
    });
    return app;
}
//# sourceMappingURL=app.js.map