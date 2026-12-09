import { defineConfig, type Plugin } from 'vite';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export interface ProxyTargets {
  httpTarget: string;
  wsTarget: string;
}

/**
 * N0-8: Menyajikan route `/fallback` yang diarahkan ke berkas lokal statis `/fallback.html`.
 */
function fallbackRoutePlugin(): Plugin {
  const rewrite = (req: { url?: string }, _res: unknown, next: () => void) => {
    if (req.url === '/fallback' || req.url === '/fallback/') {
      req.url = '/fallback.html';
    }
    next();
  };
  return {
    name: 'signage-fallback-route',
    configureServer(server) {
      server.middlewares.use(rewrite);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite);
    }
  };
}

/**
 * N0-6: Menentukan target proksi `/api`, `/ws`, dan `/healthz` dari variabel lingkungan `SERVER_URL`
 * (bukan `localhost:3000` yang di-hardcode). Fallback dev lokal hanya memakai loopback `127.0.0.1:3000`.
 */
export function resolveProxyTargets(env: Record<string, string | undefined> = process.env): ProxyTargets {
  const raw = (env.SERVER_URL || '').trim().replace(/\/+$/, '');
  const httpTarget = raw || 'http://127.0.0.1:3000';
  const wsTarget = httpTarget.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return { httpTarget, wsTarget };
}

/**
 * Dev-only same-origin proxy (`/__dev_proxy`) agar mode `pnpm dev` / `pnpm start` (browser-only)
 * dapat menghubungi `signage-server` di port/IP LAN mana pun tanpa terblokir CORS browser,
 * tanpa perlu mengaktifkan CORS wildcard di `signage-server` (menjaga SV-07 tetap ketat).
 */
function devSameOriginProxyPlugin(): Plugin {
  const middleware = (req: any, res: any, next: () => void) => {
    const reqUrl = String(req.url || '');
    if (reqUrl !== '/__dev_proxy' && !reqUrl.startsWith('/__dev_proxy?')) {
      next();
      return;
    }
    if ((req.method || '').toUpperCase() !== 'POST') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }

    const rawTarget = String(req.headers['x-signage-target-url'] || '').trim();
    const targetMethod = String(req.headers['x-signage-target-method'] || 'GET').trim().toUpperCase();
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(rawTarget);
      if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
        throw new Error('Only http/https allowed');
      }
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Invalid X-Signage-Target-Url' }));
      return;
    }

    const forwardHeaders: Record<string, string> = {};
    const rawHeadersHeader = req.headers['x-signage-target-headers'];
    if (typeof rawHeadersHeader === 'string' && rawHeadersHeader.trim()) {
      try {
        const parsed = JSON.parse(rawHeadersHeader);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            const lower = k.toLowerCase();
            if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
            if (typeof v === 'string') forwardHeaders[k] = v;
          }
        }
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Invalid X-Signage-Target-Headers' }));
        return;
      }
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const bodyBuf = targetMethod === 'GET' || targetMethod === 'HEAD' ? Buffer.alloc(0) : Buffer.concat(chunks);
      if (bodyBuf.length > 0 && !Object.keys(forwardHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        forwardHeaders['Content-Length'] = String(bodyBuf.length);
      }

      const requestFn = parsedTarget.protocol === 'https:' ? httpsRequest : httpRequest;
      const upstream = requestFn(
        parsedTarget,
        { method: targetMethod, headers: forwardHeaders, timeout: 30_000 },
        (upRes) => {
          res.statusCode = upRes.statusCode || 502;
          for (const [k, v] of Object.entries(upRes.headers)) {
            const lower = k.toLowerCase();
            if (lower === 'transfer-encoding' || lower === 'connection') continue;
            if (v !== undefined) res.setHeader(k, v);
          }
          upRes.pipe(res);
        }
      );

      upstream.on('error', (err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('X-Signage-Proxy-Error', '1');
          res.end(JSON.stringify({ error: err.message || 'Upstream connection failed' }));
        } else if (!res.writableEnded) {
          res.end();
        }
      });

      if (bodyBuf.length > 0) upstream.write(bodyBuf);
      upstream.end();
    });
  };

  return {
    name: 'signage-dev-same-origin-proxy',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    }
  };
}

function buildProxyConfig(env: Record<string, string | undefined> = process.env) {
  const { httpTarget, wsTarget } = resolveProxyTargets(env);
  return {
    '/api': {
      target: httpTarget,
      changeOrigin: true
    },
    '/healthz': {
      target: httpTarget,
      changeOrigin: true
    },
    '/ws': {
      target: wsTarget,
      ws: true,
      changeOrigin: true,
      configure: (proxy: any) => {
        // SC-18 / SEC-T27: signage-server menolak header Origin browser pada /ws/player;
        // hapus header Origin saat proksi dev meneruskan koneksi ke server.
        proxy.on('proxyReqWs', (proxyReq: any) => {
          proxyReq.removeHeader('origin');
        });
      }
    }
  };
}

export default defineConfig(({ mode }) => {
  const proxy = buildProxyConfig(process.env);

  return {
    plugins: [fallbackRoutePlugin(), devSameOriginProxyPlugin()],
    define: {
      // DEC-008: Default SECURE_CONNECTION=0 (izinkan HTTP di LAN; setel SECURE_CONNECTION=1 untuk wajib HTTPS + CA pin)
      __SIGNAGE_SECURE_CONNECTION__: JSON.stringify(process.env.SECURE_CONNECTION === '1' ? '1' : '0'),
      // SN0-2 / ND-04: SIGNAGE_ALLOW_INSECURE hanya diteruskan pada mode development; produksi selalu kosong
      __SIGNAGE_ALLOW_INSECURE__: JSON.stringify(
        mode === 'development' && process.env.SIGNAGE_ALLOW_INSECURE === '1' ? '1' : ''
      )
    },
    server: {
      // SN0-3 / ND-02: ikat hanya ke loopback 127.0.0.1 (dev server tidak untuk produksi)
      host: '127.0.0.1',
      port: 5174,
      proxy
    },
    preview: {
      // SN0-3 / N0-6 / ND-02: ikat hanya ke loopback 127.0.0.1 (digantikan apps/host pada N1-1)
      host: '127.0.0.1',
      port: 5174,
      proxy
    },
    build: {
      rollupOptions: {
        external: ['node:crypto', 'crypto', 'ws']
      }
    }
  };
});
