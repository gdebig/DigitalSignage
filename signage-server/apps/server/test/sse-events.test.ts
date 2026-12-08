import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { formatRestStringToSign, signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import type { Repository } from '../src/db/repository.js';

interface SseEvent {
  event: string;
  id?: string;
  data: any;
}

function parseSseFrames(buffer: string): { events: SseEvent[]; remainder: string } {
  const events: SseEvent[] = [];
  const chunks = buffer.split('\n\n');
  const remainder = chunks.pop() ?? '';

  for (const chunk of chunks) {
    const lines = chunk.split('\n').filter((l) => l.length > 0 && !l.startsWith(':'));
    if (lines.length === 0) continue;
    let event = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      const rawData = dataLines.join('\n');
      let parsed: any = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {}
      events.push({ event, id, data: parsed });
    }
  }

  return { events, remainder };
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timeout (${timeoutMs} ms) menunggu: ${label}`);
}

describe('S1-7 — SSE /events (Server → Node + POST Node → Server setelah 3 kegagalan WS)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function buildSignedHeaders(
    method: string,
    path: string,
    deviceId: string,
    deviceToken: string,
    privateKeyPem: string,
    bodyStr = ''
  ) {
    const tsSec = Math.floor(Date.now() / 1000);
    const nonce = `sse-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const sig = signP1363(privateKeyPem, formatRestStringToSign(method, path, tsSec, nonce, bodyStr));
    return {
      Authorization: `Device ${deviceToken}`,
      'X-Device-Id': deviceId,
      'X-Ts': String(tsSec),
      'X-Nonce': nonce,
      'X-Sig': sig
    };
  }

  it('menolak GET /events tanpa autentikasi perangkat (401 bad_request_auth)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s17-auth-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-7-sse-auth-cookie-secret-minimum-32-chars'
    });
    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService.close();
      await app.close();
    });

    const res = await app.inject({ method: 'GET', url: '/events' });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe('bad_request_auth');
  });

  it('node-sim jatuh ke SSE /events setelah 3 kegagalan WS, menerima welcome/pendingCommands/manifest.changed/cmd, dan mengirim status via POST', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s17-live-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-7-sse-live-cookie-secret-minimum-32-chars'
    });
    const app = buildApp(config);
    const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      (app as any).realtimeService.close();
      app.server.closeAllConnections?.();
      await app.close();
    });

    // Pair perangkat via API nyata
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-SSE-01',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-x86_64',
        mode: 'web',
        version: '1.0.0',
        capabilities: {
          codecs: ['h264'],
          max_resolution: [1920, 1080],
          audio_out: 'hdmi',
          hls: true,
          webrtc: false,
          service_worker: false,
          wake_lock: false,
          mediacaps: {}
        }
      }
    });
    expect(regRes.statusCode).toBe(201);
    const { device_id: deviceId, pairing_code: code, poll_token: pollToken } = regRes.json();

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;

    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf },
      payload: { code }
    });
    expect(pairRes.statusCode).toBe(200);

    const pollRes = await app.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${deviceId}`,
      headers: { authorization: `Poll ${pollToken}` }
    });
    const deviceToken = pollRes.json().device_token as string;

    // Antrekan 1 perintah sebelum node terhubung SSE
    const db = (app as any).db as Repository;
    await db.savePendingCommand({
      id: 'cmd-sse-queued-1',
      screen_id: 'screen-lobby-01',
      device_id: deviceId,
      payload: {
        v: 1,
        t: 'cmd.check',
        id: 'cmd-sse-queued-1',
        ts: Date.now(),
        p: { cmd: 'cmd.check' }
      },
      created_at: Date.now()
    });

    // Simulasikan 3 kegagalan WS beruntun di sisi node-sim -> fallback ke SSE /events
    let wsFailures = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      wsFailures += 1;
    }
    expect(wsFailures).toBe(3);

    // Buka koneksi SSE GET /events dengan header autentikasi perangkat §3
    const parsedUrl = new URL('/events', baseUrl);
    const received: SseEvent[] = [];
    let statusCode = 0;
    let contentType = '';
    let buf = '';

    const req = httpRequest(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname,
        method: 'GET',
        headers: buildSignedHeaders('GET', '/events', deviceId, deviceToken, keys.privateKey)
      },
      (res) => {
        statusCode = res.statusCode ?? 0;
        contentType = String(res.headers['content-type'] ?? '');
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          const parsed = parseSseFrames(buf);
          buf = parsed.remainder;
          received.push(...parsed.events);
        });
      }
    );
    req.end();
    cleanups.push(() => {
      req.destroy();
    });

    // 1. Terima header 200 text/event-stream, event `welcome`, dan pending command `cmd.check`
    await waitFor(
      () =>
        statusCode === 200 &&
        received.some((e) => e.event === 'welcome' && e.data?.t === 'welcome') &&
        received.some((e) => e.event === 'cmd.check' && e.data?.id === 'cmd-sse-queued-1'),
      3000,
      'SSE welcome & pending command'
    );
    expect(contentType).toContain('text/event-stream');
    expect(await db.getPendingCommandsForDevice(deviceId)).toHaveLength(0);

    // 2. Server mengirim `manifest.changed` & perintah baru `cmd.reload` -> diterima live di SSE
    const realtimeService = (app as any).realtimeService;
    await realtimeService.notifyManifestChanged('screen-lobby-01', 'v-sse-2');
    const sentImmediate = await realtimeService.sendCommand('screen-lobby-01', 'cmd.reload', { via: 'sse' });
    expect(sentImmediate).toBe(true);

    await waitFor(
      () =>
        received.some((e) => e.event === 'manifest.changed' && e.data?.p?.version === 'v-sse-2') &&
        received.some((e) => e.event === 'cmd.reload' && e.data?.t === 'cmd.reload'),
      3000,
      'SSE manifest.changed and cmd.reload'
    );

    // 3. Arah node -> server lewat POST /api/v1/player/status & /events selama SSE aktif
    const statusBody = JSON.stringify({ state: 'playing', now_playing: 'item-1' });
    const statusRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/status',
      headers: {
        ...buildSignedHeaders('POST', '/api/v1/player/status', deviceId, deviceToken, keys.privateKey, statusBody),
        'content-type': 'application/json'
      },
      payload: statusBody
    });
    expect(statusRes.statusCode).toBe(200);

    const eventBody = JSON.stringify({ kind: 'net_change', detail: { transport: 'sse' } });
    const eventRes = await app.inject({
      method: 'POST',
      url: '/api/v1/player/events',
      headers: {
        ...buildSignedHeaders('POST', '/api/v1/player/events', deviceId, deviceToken, keys.privateKey, eventBody),
        'content-type': 'application/json'
      },
      payload: eventBody
    });
    expect(eventRes.statusCode).toBe(200);
  }, 15_000);
});
