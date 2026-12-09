import { defineConfig, type Plugin } from 'vite';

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
      changeOrigin: true
    }
  };
}

export default defineConfig(({ mode }) => {
  const proxy = buildProxyConfig(process.env);

  return {
    plugins: [fallbackRoutePlugin()],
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
