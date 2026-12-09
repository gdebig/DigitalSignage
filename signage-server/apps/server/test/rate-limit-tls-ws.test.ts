import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const CADDYFILE_PATH = resolve(__dirname, '../../../deploy/Caddyfile');

describe('SK1-2 — Header Keamanan, TLS 1.3 Caddy, Rate Limit API Global, & Batas Koneksi/Payload WebSocket', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupApp(extraEnv: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-2-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sk1-2-cookie-secret-minimum-32-chars-long',
      ...extraEnv
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      await app.close();
    });
    return { app, config, dir };
  }

  it('enforces global API rate limit per IP, ignores spoofed X-Forwarded-For without TRUST_PROXY, and emits SV-09/SV-26 headers', async () => {
    const { app } = await setupApp({
      API_RATE_LIMIT_MAX: '4',
      TRUST_PROXY: ''
    });

    // 4 permintaan pertama sukses & membawa header rate limit + CORP
    for (let i = 0; i < 4; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/config/fingerprint',
        // Coba spoofing X-Forwarded-For tanpa TRUST_PROXY -> tetap masuk bucket IP yang sama
        headers: { 'x-forwarded-for': `203.0.113.${i + 10}` }
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-ratelimit-limit']).toBe('4');
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(res.headers['cache-control']).toBe('no-store');
    }

    // Permintaan ke-5 -> 429 + Retry-After
    const blocked = await app.inject({
      method: 'GET',
      url: '/api/v1/config/fingerprint',
      headers: { 'x-forwarded-for': '203.0.113.99' }
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(blocked.json().code).toBe('rate_limited');

    // Dengan TRUST_PROXY=127.0.0.1, klien berbeda di belakang proxy memiliki bucket terpisah
    const { app: proxiedApp } = await setupApp({
      API_RATE_LIMIT_MAX: '2',
      TRUST_PROXY: '127.0.0.1'
    });
    for (let i = 0; i < 2; i++) {
      const r = await proxiedApp.inject({
        method: 'GET',
        url: '/api/v1/config/fingerprint',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.10' }
      });
      expect(r.statusCode).toBe(200);
    }
    const rBlocked = await proxiedApp.inject({
      method: 'GET',
      url: '/api/v1/config/fingerprint',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' }
    });
    expect(rBlocked.statusCode).toBe(429);

    const rOtherIp = await proxiedApp.inject({
      method: 'GET',
      url: '/api/v1/config/fingerprint',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.20' }
    });
    expect(rOtherIp.statusCode).toBe(200);
  });

  it('hardens deploy/Caddyfile with TLS 1.3, SV-09/SV-26 security headers, API no-store, and request body limits', () => {
    const caddy = readFileSync(CADDYFILE_PATH, 'utf8');
    expect(caddy).toMatch(/protocols\s+tls1\.3/i);
    expect(caddy).toContain('-Server');
    expect(caddy).toContain('Strict-Transport-Security');
    expect(caddy).toContain('Content-Security-Policy');
    expect(caddy).toContain('Cross-Origin-Resource-Policy');
    expect(caddy).toMatch(/Cache-Control\s+"no-store"/);
    expect(caddy).toContain('request_body');
    const nonCommentLines = caddy
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(nonCommentLines).not.toContain('/metrics');
  });

  it('enforces WebSocket per-IP cap, total connection cap, and maxPayload limit (SV-28 / SC-09)', async () => {
    const { app } = await setupApp({
      WS_MAX_CONNECTIONS_PER_IP: '2',
      WS_MAX_CONNECTIONS_TOTAL: '2',
      WS_MAX_PAYLOAD_BYTES: '4096'
    });

    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = `${address.replace(/^http/, 'ws')}/ws/player`;
    const sockets: WebSocket[] = [];
    cleanups.push(async () => {
      for (const s of sockets) {
        try {
          s.terminate();
        } catch {}
      }
    });

    const openWs = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        sockets.push(ws);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });

    // 1. 2 koneksi pertama berhasil terbuka
    const ws1 = await openWs();
    const ws2 = await openWs();

    // 2. Koneksi ke-3 dari IP yang sama langsung ditutup oleh server (batas per-IP / total = 2)
    const ws3CloseCode = await new Promise<number>((resolve) => {
      const ws3 = new WebSocket(wsUrl);
      sockets.push(ws3);
      ws3.once('close', (code) => resolve(code));
      ws3.once('error', () => resolve(1008));
    });
    expect([1008, 1013]).toContain(ws3CloseCode);

    // 3. Payload melebihi maxPayload (4096 byte) memutus koneksi dengan kode 1009 (Message Too Big)
    const oversizedCloseCode = await new Promise<number>((resolve) => {
      ws1.once('close', (code) => resolve(code));
      ws1.send('x'.repeat(8192));
    });
    expect(oversizedCloseCode).toBe(1009);

    // 4. Setelah ws1 tertutup, slot terbuka lagi -> koneksi baru dapat dibuka
    const ws4 = await openWs();
    expect(ws4.readyState).toBe(WebSocket.OPEN);
    ws2.close();
    ws4.close();
  });
});
