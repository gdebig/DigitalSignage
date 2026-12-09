import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyBaseSecurityHeaders,
  assertLoopbackHost,
  LOOPBACK_HOST,
  safeResolveWithin,
  verifyLoopbackRequest
} from './security.js';
import { HostStateStore } from './storage.js';
import { HostMediaStore, MediaStoreError } from './media.js';
import { HostWatchdog } from './watchdog.js';
import { HostEventQueue } from './event-queue.js';
import { captureHostScreenshot, readSystemInfo } from './sysinfo.js';
import { loadProvisioningConfig } from './provisioning.js';
import { attachHostWsProxy, handleHostNetFetch, isSecureConnectionEnabled } from './net.js';
import { LinuxCecDisplayPowerAdapter } from './display-power.js';
import type { SdNotifyOptions } from './sd-notify.js';

/**
 * SN1-2 / ND-11: Bangun header CSP ketat untuk halaman player.
 * Profil bawaan `strict` membatasi `frame-src 'self'` dan `connect-src 'self'`.
 */
export function buildHostCsp(options?: {
  contentProfile?: 'strict' | 'web-enabled';
  frameAllowlist?: string[];
}): string {
  const frameSources = ["'self'"];
  if (options?.contentProfile === 'web-enabled' && Array.isArray(options.frameAllowlist)) {
    for (const raw of options.frameAllowlist) {
      const cleaned = String(raw || '').trim().toLowerCase();
      if (/^[a-z0-9.*-]+$/.test(cleaned) && cleaned !== '*') {
        frameSources.push(`https://${cleaned}`);
      }
    }
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    `frame-src ${frameSources.join(' ')}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join('; ');
}

const HOST_INDEX_CSP = buildHostCsp({ contentProfile: 'strict' });

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB
const HOST_VERSION = '1.0.0';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

export interface HostServerOptions {
  host?: string;
  port?: number;
  stateDir: string;
  webDistDir?: string;
  hostToken?: string;
  nowProvider?: () => number;
  watchdogMaxSilenceMs?: number;
  watchdogIntervalMs?: number;
  sdNotifySender?: SdNotifyOptions['sender'];
  sdNotifyEnv?: NodeJS.ProcessEnv;
  thermalDir?: string;
  screenshotCapturer?: () => Promise<Buffer | null>;
  bootConfigPath?: string;
  mdnsDiscoverer?: () => Promise<string[]>;
  allowInsecureProvisioning?: boolean;
  caFingerprint?: string;
  /** DEC-008: Default false (`SECURE_CONNECTION=0`). Jika true (`1`), tolak HTTP/WS polos. */
  secureConnection?: boolean;
  allowInsecureNetProxy?: boolean;
  maxApiRequestsPerMinute?: number;
  displayPowerAdapter?: {
    setPower: (state: 'on' | 'standby') => Promise<void>;
    getActualState: () => Promise<'on' | 'standby' | 'absent' | 'unknown'>;
  };
}

export interface HostServerInstance {
  readonly server: Server;
  readonly store: HostStateStore;
  readonly mediaStore: HostMediaStore;
  readonly watchdog: HostWatchdog;
  readonly eventQueue: HostEventQueue;
  readonly hostToken: string;
  start: () => Promise<{ host: string; port: number }>;
  stop: () => Promise<void>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  applyBaseSecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function readRequestBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Body melebihi batas ukuran maksimum'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function injectHostMeta(html: string, hostToken: string, secureConnection: boolean): string {
  const metaTags =
    `<meta name="signage-shell" content="host">\n` +
    `<meta name="signage-host-token" content="${hostToken}">\n` +
    `<meta name="signage-secure-connection" content="${secureConnection ? '1' : '0'}">\n`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `${metaTags}</head>`);
  }
  return `${metaTags}${html}`;
}

export function createHostServer(options: HostServerOptions): HostServerInstance {
  const host = assertLoopbackHost(options.host ?? LOOPBACK_HOST);
  const requestedPort = options.port ?? 5174;
  const hostToken = options.hostToken || randomBytes(32).toString('hex');
  const secureConnection = options.secureConnection ?? isSecureConnectionEnabled();
  const store = new HostStateStore(options.stateDir);
  const mediaStore = new HostMediaStore(options.stateDir);
  const eventQueue = new HostEventQueue(options.stateDir);
  const watchdog = new HostWatchdog({
    stateDir: options.stateDir,
    maxSilenceMs: options.watchdogMaxSilenceMs,
    nowProvider: options.nowProvider,
    sdNotifyOptions: {
      sender: options.sdNotifySender,
      env: options.sdNotifyEnv
    }
  });
  const startedAt = Date.now();
  const displayPower = options.displayPowerAdapter ?? new LinuxCecDisplayPowerAdapter();
  let desiredDisplayPower: 'on' | 'standby' | 'unknown' = 'on';
  const maxApiPerMin = options.maxApiRequestsPerMinute ?? 600;
  const apiRequestTimestamps: number[] = [];

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const webDistDir = resolve(options.webDistDir || resolve(currentDir, '../../web/dist'));

  let boundPort = requestedPort;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    const parsedUrl = new URL(rawUrl, `http://${LOOPBACK_HOST}:${boundPort || 5174}`);
    const pathname = parsedUrl.pathname;

    // 1. Endpoint kesehatan host (loopback Host wajib, tanpa token agar kiosk/healthcheck bisa probe)
    if (pathname === '/__health') {
      const guard = verifyLoopbackRequest(req, boundPort, hostToken, {
        requireToken: false,
        allowNoneFetchSite: true
      });
      if (!guard.ok) {
        sendJson(res, guard.statusCode || 403, { error: guard.error, code: guard.code });
        return;
      }
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        shell: 'host',
        version: HOST_VERSION,
        secure_connection: secureConnection,
        uptime_s: Math.floor((Date.now() - startedAt) / 1000),
        renderer_alive: watchdog.isRendererAlive(),
        last_alive_age_ms: watchdog.getLastAliveAgeMs(),
        unclean_shutdown: watchdog.wasUncleanShutdown()
      });
      return;
    }

    // 1b. N1-2: Penyajian streaming media committed (`GET`/`HEAD /__media/<sha>`) dengan Range seek
    //     Tetap wajib Host loopback & Origin/Sec-Fetch-Site same-origin (ND-10), tanpa X-Signage-Host agar <video>/<img> bisa seek langsung.
    if (
      (method === 'GET' || method === 'HEAD') &&
      pathname.startsWith('/__media/') &&
      !pathname.endsWith('/offset') &&
      !pathname.endsWith('/commit') &&
      !pathname.endsWith('.part')
    ) {
      const guard = verifyLoopbackRequest(req, boundPort, hostToken, {
        requireToken: false,
        allowNoneFetchSite: true
      });
      if (!guard.ok) {
        sendJson(res, guard.statusCode || 403, { error: guard.error, code: guard.code });
        return;
      }
      const sha = pathname.slice('/__media/'.length);
      try {
        const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
        mediaStore.serveCommitted(sha, rangeHeader, method, res);
      } catch (err: any) {
        if (err instanceof MediaStoreError) {
          sendJson(res, err.statusCode, { error: err.message, code: err.code, ...err.extra });
        } else {
          sendJson(res, 400, { error: err?.message || 'Permintaan media tidak valid' });
        }
      }
      return;
    }

    // 2. Seluruh endpoint internal /__* lainnya wajib melewati proteksi penuh ND-10 (Host + Origin + Sec-Fetch-Site + X-Signage-Host)
    if (pathname.startsWith('/__')) {
      const guard = verifyLoopbackRequest(req, boundPort, hostToken, {
        requireToken: true,
        allowNoneFetchSite: false
      });
      if (!guard.ok) {
        sendJson(res, guard.statusCode || 403, { error: guard.error, code: guard.code });
        return;
      }

      // ND-10(e): Batas laju permintaan pada API host sensitif (/__*)
      const nowRl = Date.now();
      const cutoffRl = nowRl - 60_000;
      while (apiRequestTimestamps.length > 0 && apiRequestTimestamps[0] <= cutoffRl) {
        apiRequestTimestamps.shift();
      }
      if (apiRequestTimestamps.length >= maxApiPerMin) {
        const retryAfter = Math.max(1, Math.ceil((apiRequestTimestamps[0] + 60_000 - nowRl) / 1000));
        res.setHeader('Retry-After', String(retryAfter));
        sendJson(res, 429, { error: 'Terlalu banyak permintaan ke API host lokal', code: 'rate_limited' });
        return;
      }
      apiRequestTimestamps.push(nowRl);

      try {
        // N1-6: Denyut hidup renderer (`POST /__alive` tiap 10 dtk)
        if (pathname === '/__alive' && method === 'POST') {
          await readRequestBody(req).catch(() => '');
          const ts = watchdog.recordAlive();
          sendJson(res, 200, { ok: true, ts });
          return;
        }

        // N2-3: Kontrol & status daya layar HDMI-CEC (`POST /__display/power`, `GET /__display/status`)
        if (pathname === '/__display/power' && method === 'POST') {
          const raw = await readRequestBody(req);
          const parsed = JSON.parse(raw || '{}');
          const state = parsed?.state;
          if (state !== 'on' && state !== 'standby') {
            sendJson(res, 400, { error: 'Field state wajib "on" atau "standby"' });
            return;
          }
          desiredDisplayPower = state;
          await displayPower.setPower(state);
          const actual = await displayPower.getActualState();
          sendJson(res, 200, { ok: true, desired: desiredDisplayPower, actual });
          return;
        }

        if (pathname === '/__display/status' && method === 'GET') {
          const actual = await displayPower.getActualState();
          sendJson(res, 200, {
            ok: true,
            display: { desired: desiredDisplayPower, actual }
          });
          return;
        }

        // N1-10: Gateway jaringan proksi REST melalui host dengan verifikasi TLS pinned CA (`/__net/fetch`)
        if (pathname === '/__net/fetch' && method === 'POST') {
          await handleHostNetFetch(req, res, store, {
            caFingerprint: options.caFingerprint,
            secureConnection,
            allowInsecureNetProxy: options.allowInsecureNetProxy
          });
          return;
        }

        // N1-8: Provisioning (/boot/firmware/signage-node.json, partisi data, env, mDNS _signage._tcp)
        if (pathname === '/__provisioning' && method === 'GET') {
          let deviceSuffix = '';
          try {
            const pub = store.getPublicKeyJwk();
            const rawId = `${pub.x || ''}${pub.y || ''}`.replace(/[^A-Za-z0-9]/g, '');
            if (rawId) deviceSuffix = rawId.slice(0, 6).toUpperCase();
          } catch {
            // fallback hostname suffix
          }
          const provisioning = await loadProvisioningConfig({
            stateDir: options.stateDir,
            bootConfigPath: options.bootConfigPath,
            allowInsecure: options.allowInsecureProvisioning ?? !secureConnection,
            mdnsDiscoverer: options.mdnsDiscoverer,
            deviceSuffix
          });
          sendJson(res, 200, { ok: true, provisioning });
          return;
        }

        // N1-7: Telemetri sistem nyata (`/__sysinfo`), tangkapan layar nyata (`/__screenshot`), & antrean event JSONL (`/__events`)
        if (pathname === '/__sysinfo' && method === 'GET') {
          const info = readSystemInfo(options.stateDir, { thermalDir: options.thermalDir });
          sendJson(res, 200, info);
          return;
        }

        if (pathname === '/__screenshot' && method === 'POST') {
          const shot = await captureHostScreenshot({ capturer: options.screenshotCapturer });
          if (!shot) {
            sendJson(res, 503, { ok: false, error: 'Tangkapan layar sistem tidak tersedia', code: 'capture_unavailable' });
            return;
          }
          sendJson(res, 200, { ok: true, data_url: shot.dataUrl, bytes: shot.bytes, mime: shot.mime });
          return;
        }

        if (pathname === '/__events') {
          if (method === 'GET') {
            sendJson(res, 200, { events: eventQueue.list() });
            return;
          }
          if (method === 'POST') {
            const raw = await readRequestBody(req);
            const parsed = JSON.parse(raw || '{}');
            const eventItem = parsed?.event ?? parsed;
            eventQueue.enqueue(eventItem);
            sendJson(res, 200, { ok: true, count: eventQueue.size() });
            return;
          }
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }

        if (pathname === '/__events/ack' && method === 'POST') {
          const raw = await readRequestBody(req);
          const parsed = JSON.parse(raw || '{}');
          const ids = Array.isArray(parsed?.ids) ? parsed.ids.map(String) : [];
          const remaining = eventQueue.ack(ids);
          sendJson(res, 200, { ok: true, remaining });
          return;
        }

        // N1-2: Endpoint manajemen media di host
        if (pathname === '/__media' && method === 'GET') {
          sendJson(res, 200, { assets: mediaStore.listCommitted() });
          return;
        }

        if (pathname.startsWith('/__media/')) {
          const rest = pathname.slice('/__media/'.length);

          // GET /__media/<sha>/offset
          if (method === 'GET' && rest.endsWith('/offset')) {
            const sha = rest.slice(0, -'/offset'.length);
            const offset = mediaStore.getPartOffset(sha);
            sendJson(res, 200, { sha256: sha, offset });
            return;
          }

          // PUT /__media/<sha>.part?offset=N
          if (method === 'PUT' && rest.endsWith('.part')) {
            const sha = rest.slice(0, -'.part'.length);
            const offsetParam = parsedUrl.searchParams.get('offset');
            const offset = offsetParam === null ? 0 : Number(offsetParam);
            const result = await mediaStore.appendPartStream(sha, offset, req);
            sendJson(res, 200, { ok: true, sha256: sha, ...result });
            return;
          }

          // POST /__media/<sha>/commit
          if (method === 'POST' && rest.endsWith('/commit')) {
            const sha = rest.slice(0, -'/commit'.length);
            const raw = await readRequestBody(req);
            const parsed = JSON.parse(raw || '{}');
            const result = await mediaStore.commitPart(
              sha,
              Number(parsed?.size),
              String(parsed?.sha256 || ''),
              typeof parsed?.mime === 'string' ? parsed.mime : undefined
            );
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          // DELETE /__media/<sha>
          if (method === 'DELETE' && !rest.includes('/')) {
            mediaStore.deleteAsset(rest);
            sendJson(res, 200, { ok: true });
            return;
          }
        }

        if (pathname === '/__state/pubkey' && method === 'GET') {
          sendJson(res, 200, { jwk: store.getPublicKeyJwk() });
          return;
        }

        if (pathname === '/__state/keys' && method === 'DELETE') {
          store.clearKeys();
          sendJson(res, 200, { ok: true });
          return;
        }

        if (pathname === '/__state/identity') {
          if (method === 'GET') {
            sendJson(res, 200, { identity: store.getIdentity() });
            return;
          }
          if (method === 'PUT') {
            const raw = await readRequestBody(req);
            const parsed = JSON.parse(raw || '{}');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, 400, { error: 'Identity payload harus berupa objek JSON' });
              return;
            }
            const identityObj =
              Object.prototype.hasOwnProperty.call(parsed, 'identity') &&
              parsed.identity &&
              typeof parsed.identity === 'object'
                ? parsed.identity
                : parsed;
            store.setIdentity(identityObj);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (method === 'DELETE') {
            store.deleteIdentity();
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }

        if (pathname === '/__state/kv' && method === 'GET') {
          sendJson(res, 200, { kv: store.listKv() });
          return;
        }

        // N1-4: Manifest atomik (manifests/active.json & manifests/active.prev.json)
        if (pathname === '/__state/manifests/active') {
          if (method === 'GET') {
            sendJson(res, 200, { manifest: store.getActiveManifest() });
            return;
          }
          if (method === 'PUT') {
            const raw = await readRequestBody(req);
            const parsed = JSON.parse(raw || '{}');
            const manifestObj =
              parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'manifest')
                ? parsed.manifest
                : parsed;
            if (!manifestObj || typeof manifestObj !== 'object' || Array.isArray(manifestObj)) {
              sendJson(res, 400, { error: 'Manifest payload harus berupa objek JSON' });
              return;
            }
            store.setActiveManifest(manifestObj);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (method === 'DELETE') {
            store.deleteActiveManifest();
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }

        if (pathname === '/__state/manifests/prev') {
          if (method === 'GET') {
            sendJson(res, 200, { manifest: store.getPrevManifest() });
            return;
          }
          if (method === 'PUT') {
            const raw = await readRequestBody(req);
            const parsed = JSON.parse(raw || '{}');
            const manifestObj =
              parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'manifest')
                ? parsed.manifest
                : parsed;
            if (!manifestObj || typeof manifestObj !== 'object' || Array.isArray(manifestObj)) {
              sendJson(res, 400, { error: 'Manifest payload harus berupa objek JSON' });
              return;
            }
            store.setPrevManifest(manifestObj);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (method === 'DELETE') {
            store.deletePrevManifest();
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }

        if (pathname === '/__state/manifests/rollback' && method === 'POST') {
          const restored = store.rollbackManifest();
          if (!restored) {
            sendJson(res, 404, { error: 'Manifest sebelumnya tidak tersedia untuk rollback' });
            return;
          }
          sendJson(res, 200, { ok: true, manifest: restored });
          return;
        }

        if (pathname.startsWith('/__state/kv/')) {
          const encodedKey = pathname.slice('/__state/kv/'.length);
          const key = decodeURIComponent(encodedKey);
          if (method === 'GET') {
            sendJson(res, 200, { value: store.getKv(key) });
            return;
          }
          if (method === 'PUT') {
            const raw = await readRequestBody(req);
            const parsed = JSON.parse(raw || '{}');
            if (typeof parsed?.value !== 'string') {
              sendJson(res, 400, { error: 'Field value (string) wajib diisi' });
              return;
            }
            store.setKv(key, parsed.value);
            sendJson(res, 200, { ok: true });
            return;
          }
          if (method === 'DELETE') {
            store.deleteKv(key);
            sendJson(res, 200, { ok: true });
            return;
          }
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }

        if (pathname === '/__sign' && method === 'POST') {
          const raw = await readRequestBody(req);
          const parsed = JSON.parse(raw || '{}');
          let payload: string | Uint8Array;
          if (typeof parsed?.data === 'string') {
            payload = parsed.data;
          } else if (typeof parsed?.data_base64 === 'string') {
            payload = Buffer.from(parsed.data_base64, 'base64');
          } else {
            sendJson(res, 400, { error: 'Field data atau data_base64 wajib diisi' });
            return;
          }
          const sig = store.signP1363(payload);
          sendJson(res, 200, { sig });
          return;
        }

        sendJson(res, 404, { error: 'Endpoint host tidak ditemukan' });
        return;
      } catch (err: any) {
        if (err instanceof MediaStoreError) {
          sendJson(res, err.statusCode, { error: err.message, code: err.code, ...err.extra });
          return;
        }
        const code = typeof err?.statusCode === 'number' ? err.statusCode : 400;
        sendJson(res, code, { error: err?.message || 'Permintaan tidak valid' });
        return;
      }
    }

    // 3. Penyajian berkas statis apps/web/dist (wajib Host loopback)
    const staticGuard = verifyLoopbackRequest(req, boundPort, hostToken, {
      requireToken: false,
      allowNoneFetchSite: true
    });
    if (!staticGuard.ok) {
      sendJson(res, staticGuard.statusCode || 403, { error: staticGuard.error, code: staticGuard.code });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const mappedRel =
      pathname === '/' || pathname === '/index.html'
        ? 'index.html'
        : pathname === '/fallback' || pathname === '/fallback/'
          ? 'fallback.html'
          : pathname.replace(/^\/+/, '');

    let targetPath = safeResolveWithin(webDistDir, mappedRel);
    if (!targetPath || !existsSync(targetPath) || statSync(targetPath).isDirectory()) {
      // SPA fallback hanya bila berkas bukan aset ber-ekstensi
      if (!extname(mappedRel)) {
        const indexFallback = join(webDistDir, 'index.html');
        if (existsSync(indexFallback)) {
          targetPath = indexFallback;
        } else {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }
      } else {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
    }

    const ext = extname(targetPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    applyBaseSecurityHeaders(res);

    if (targetPath === join(webDistDir, 'index.html')) {
      const html = injectHostMeta(readFileSync(targetPath, 'utf8'), hostToken, secureConnection);
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': HOST_INDEX_CSP,
        'Content-Length': buf.length
      });
      res.end(method === 'HEAD' ? undefined : buf);
      return;
    }

    const buf = readFileSync(targetPath);
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'Content-Length': buf.length
    });
    res.end(method === 'HEAD' ? undefined : buf);
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err?.message || 'Internal host error' });
      }
    });
  });

  // N1-10: Pasang proksi WebSocket loopback `/__net/ws` dengan TLS pinning
  const wsProxy = attachHostWsProxy(server, store, hostToken, () => boundPort, {
    caFingerprint: options.caFingerprint,
    secureConnection,
    allowInsecureNetProxy: options.allowInsecureNetProxy
  });

  return {
    server,
    store,
    mediaStore,
    watchdog,
    eventQueue,
    hostToken,
    start: () =>
      new Promise((resolveStart, rejectStart) => {
        server.once('error', rejectStart);
        server.listen(requestedPort, host, () => {
          server.removeListener('error', rejectStart);
          const address = server.address();
          if (!address || typeof address === 'string') {
            rejectStart(new Error('Gagal mendapatkan alamat TCP loopback host'));
            return;
          }
          boundPort = address.port;
          const unclean = watchdog.acquireLock();
          if (unclean) {
            watchdog.startBackgroundIntegrityCheck(mediaStore);
          }
          watchdog.startTimer(options.watchdogIntervalMs);
          resolveStart({ host: address.address, port: address.port });
        });
      }),
    stop: () =>
      new Promise((resolveStop) => {
        watchdog.releaseLock();
        wsProxy.close();
        if (!server.listening) {
          resolveStop();
          return;
        }
        server.closeAllConnections?.();
        server.close(() => resolveStop());
      })
  };
}
