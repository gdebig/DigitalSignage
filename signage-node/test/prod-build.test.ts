import { describe, it, expect, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerSim } from '../tools/server-sim/src/index.js';
import viteConfigExport, { resolveProxyTargets } from '../apps/web/vite.config.js';

const ROOT_PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const SERVICE_PATH = fileURLToPath(new URL('../deploy/linux/signage-node.service', import.meta.url));
const WEB_DIR = fileURLToPath(new URL('../apps/web', import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status > 0) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

describe('N0-6 — Production Web Build, Loopback Preview & Env-Driven Proxy', () => {
  const procs: ChildProcess[] = [];

  afterEach(() => {
    while (procs.length > 0) {
      const p = procs.pop()!;
      if (p.exitCode === null && !p.killed) {
        p.kill('SIGKILL');
      }
    }
  });

  it('declares build:web and loopback start:prod in package.json and wires ExecStart in systemd unit', () => {
    const pkg = JSON.parse(readFileSync(ROOT_PKG_PATH, 'utf8'));
    expect(pkg.scripts['build:web']).toBeDefined();
    expect(pkg.scripts['build:web']).toContain('@signage/web build');

    expect(pkg.scripts['start:prod']).toBeDefined();
    expect(pkg.scripts['start:prod']).toContain('127.0.0.1');
    expect(pkg.scripts['start:prod']).toContain('5174');

    const unit = readFileSync(SERVICE_PATH, 'utf8');
    expect(unit).toContain('Type=notify');
    expect(unit).toContain('ExecStart=/usr/bin/node apps/host/dist/index.js --host 127.0.0.1 --port 5174');
  });

  it('resolves /api and /ws proxy targets dynamically from SERVER_URL env without hardcoding localhost:3000', () => {
    expect(resolveProxyTargets({ SERVER_URL: 'https://192.168.1.10' })).toEqual({
      httpTarget: 'https://192.168.1.10',
      wsTarget: 'wss://192.168.1.10'
    });

    expect(resolveProxyTargets({ SERVER_URL: 'https://signage.local:8443///' })).toEqual({
      httpTarget: 'https://signage.local:8443',
      wsTarget: 'wss://signage.local:8443'
    });

    expect(resolveProxyTargets({ SERVER_URL: 'http://127.0.0.1:4123/' })).toEqual({
      httpTarget: 'http://127.0.0.1:4123',
      wsTarget: 'ws://127.0.0.1:4123'
    });

    // Verify Vite config factory uses process.env.SERVER_URL on both server and preview
    const prevServerUrl = process.env.SERVER_URL;
    process.env.SERVER_URL = 'https://cms.signage.internal';
    try {
      const resolved =
        typeof viteConfigExport === 'function'
          ? viteConfigExport({ mode: 'production', command: 'serve' } as any)
          : viteConfigExport;
      expect((resolved as any).preview.host).toBe('127.0.0.1');
      expect((resolved as any).preview.port).toBe(5174);
      expect((resolved as any).preview.proxy['/api'].target).toBe('https://cms.signage.internal');
      expect((resolved as any).preview.proxy['/ws'].target).toBe('wss://cms.signage.internal');
      expect((resolved as any).preview.proxy['/healthz'].target).toBe('https://cms.signage.internal');
      expect((resolved as any).server.proxy['/api'].target).toBe('https://cms.signage.internal');
      expect((resolved as any).server.proxy['/ws'].target).toBe('wss://cms.signage.internal');
    } finally {
      if (prevServerUrl === undefined) delete process.env.SERVER_URL;
      else process.env.SERVER_URL = prevServerUrl;
    }
  });

  it('serves built dist on 127.0.0.1 only and proxies /healthz and /api/* to SERVER_URL', async () => {
    const simPort = await getFreePort();
    const previewPort = await getFreePort();
    const sim = createServerSim({ fault: 'none' });
    await sim.app.listen({ port: simPort, host: '127.0.0.1' });

    const localViteBin = resolve(WEB_DIR, 'node_modules/.bin/vite');
    const cmd = existsSync(localViteBin) ? localViteBin : 'pnpm';
    const args = existsSync(localViteBin)
      ? ['preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort']
      : ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'];

    try {
      const proc = spawn(cmd, args, {
        cwd: WEB_DIR,
        env: {
          ...process.env,
          SERVER_URL: `http://127.0.0.1:${simPort}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      procs.push(proc);

      const baseUrl = `http://127.0.0.1:${previewPort}`;
      await waitForHttp(`${baseUrl}/`);

      // 1. Serves static built dist index.html
      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      const html = await rootRes.text();
      expect(html).toContain('<div id="display-content"');

      // 2. Proxies /healthz to SERVER_URL
      const healthRes = await fetch(`${baseUrl}/healthz`);
      expect(healthRes.status).toBe(200);
      const healthJson = await healthRes.json();
      expect(healthJson.status).toBe('pass');

      // 3. Proxies /api/v1/player/pairing/test-dev to SERVER_URL
      const apiRes = await fetch(`${baseUrl}/api/v1/player/pairing/test-dev`);
      expect(apiRes.status).toBe(200);
      const apiJson = await apiRes.json();
      expect(apiJson.status).toBe('paired');

      // 4. Verify ss -ltn shows listener bound strictly to 127.0.0.1:<previewPort> (never wildcard)
      const ssRes = spawnSync('ss', ['-ltn'], { encoding: 'utf8' });
      if (ssRes.status === 0) {
        const matchingLines = ssRes.stdout
          .split(/\r?\n/)
          .filter((l) => l.includes(`:${previewPort}`));
        expect(matchingLines.length).toBeGreaterThanOrEqual(1);
        for (const line of matchingLines) {
          expect(line).toContain(`127.0.0.1:${previewPort}`);
          expect(line).not.toContain(`0.0.0.0:${previewPort}`);
          expect(line).not.toContain(`[::]:${previewPort}`);
          expect(line).not.toContain(`*:${previewPort}`);
        }
      }

      proc.kill('SIGTERM');
      await new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    } finally {
      await sim.app.close();
    }
  }, 20_000);

  it('tunnels /__dev_ws_proxy dynamically to arbitrary server IP/port without SERVER_URL and strips Origin header', async () => {
    const upstreamPort = await getFreePort();
    const previewPort = await getFreePort();
    let seenOrigin: string | undefined = 'NOT_CALLED';
    let seenSubprotocol: string | undefined;

    // Minimal RFC 6455 upstream WebSocket server on a dynamic non-3000 port
    const upstreamSockets = new Set<net.Socket>();
    const upstreamSrv = http.createServer();
    upstreamSrv.on('upgrade', (req, socket) => {
      upstreamSockets.add(socket as net.Socket);
      socket.once('close', () => upstreamSockets.delete(socket as net.Socket));
      seenOrigin = req.headers.origin;
      seenSubprotocol = req.headers['sec-websocket-protocol'] as string | undefined;
      const key = String(req.headers['sec-websocket-key'] || '');
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          (seenSubprotocol ? `Sec-WebSocket-Protocol: ${seenSubprotocol}\r\n` : '') +
          '\r\n'
      );
      socket.on('data', (chunk) => socket.write(chunk));
    });
    await new Promise<void>((r) => upstreamSrv.listen(upstreamPort, '127.0.0.1', () => r()));

    const localViteBin = resolve(WEB_DIR, 'node_modules/.bin/vite');
    const cmd = existsSync(localViteBin) ? localViteBin : 'pnpm';
    const args = existsSync(localViteBin)
      ? ['preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort']
      : ['exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'];

    try {
      const cleanEnv = { ...process.env };
      delete cleanEnv.SERVER_URL;
      const proc = spawn(cmd, args, {
        cwd: WEB_DIR,
        env: cleanEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      procs.push(proc);

      const baseUrl = `http://127.0.0.1:${previewPort}`;
      await waitForHttp(`${baseUrl}/`);

      // 1. Valid dynamic target /ws/player with browser Origin header -> 101, Origin stripped, payload echoed
      const targetWs = `ws://127.0.0.1:${upstreamPort}/ws/player`;
      const echoed = await new Promise<string>((resolveEcho, rejectEcho) => {
        const req = http.request({
          host: '127.0.0.1',
          port: previewPort,
          path: `/__dev_ws_proxy?target=${encodeURIComponent(targetWs)}`,
          headers: {
            Upgrade: 'websocket',
            Connection: 'Upgrade',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            'Sec-WebSocket-Protocol': 'signage.v1',
            Origin: `http://127.0.0.1:${previewPort}`
          }
        });
        req.on('upgrade', (res, socket) => {
          expect(res.statusCode).toBe(101);
          expect(res.headers['sec-websocket-protocol']).toBe('signage.v1');
          socket.once('data', (buf) => {
            socket.destroy();
            resolveEcho(buf.toString('utf8'));
          });
          socket.write('PING_DYNAMIC_WS');
        });
        req.on('response', (res) => rejectEcho(new Error(`Unexpected HTTP ${res.statusCode}`)));
        req.on('error', rejectEcho);
        req.end();
      });

      expect(seenOrigin).toBeUndefined();
      expect(seenSubprotocol).toBe('signage.v1');
      expect(echoed).toBe('PING_DYNAMIC_WS');

      // 2. Non-/ws/player path MUST be rejected with 400
      const badStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = http.request({
          host: '127.0.0.1',
          port: previewPort,
          path: `/__dev_ws_proxy?target=${encodeURIComponent(`ws://127.0.0.1:${upstreamPort}/other`)}`,
          headers: {
            Upgrade: 'websocket',
            Connection: 'Upgrade',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13'
          }
        });
        req.on('response', (res) => {
          res.resume();
          resolveStatus(res.statusCode || 0);
        });
        req.on('upgrade', () => rejectStatus(new Error('Expected 400 rejection')));
        req.on('error', rejectStatus);
        req.end();
      });
      expect(badStatus).toBe(400);

      proc.kill('SIGTERM');
      await new Promise<void>((r) => proc.once('exit', () => r()));
    } finally {
      for (const s of upstreamSockets) {
        try {
          s.destroy();
        } catch {}
      }
      (upstreamSrv as any).closeAllConnections?.();
      await new Promise<void>((r) => upstreamSrv.close(() => r()));
    }
  }, 20_000);
});
