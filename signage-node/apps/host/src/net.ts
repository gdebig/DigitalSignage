import { createHash, X509Certificate } from 'node:crypto';
import { request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { checkServerIdentity, connect as tlsConnect, type DetailedPeerCertificate, type PeerCertificate } from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';
import {
  applyBaseSecurityHeaders,
  constantTimeEqualString,
  LOOPBACK_HOST
} from './security.js';
import type { HostStateStore } from './storage.js';
import { normalizeProvisioningFingerprint } from './provisioning.js';

const MAX_CHAIN_DEPTH = 10;
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_UPSTREAM_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'x-server-time',
  'retry-after',
  'cache-control',
  'last-modified'
];

export interface HostNetProxyOptions {
  caFingerprint?: string;
  /** DEC-008: Default false (SECURE_CONNECTION=0 -> LAN HTTP & HTTPS diizinkan; HTTPS tetap wajib CA pinning). */
  secureConnection?: boolean;
  allowInsecureNetProxy?: boolean;
  requestTimeoutMs?: number;
}

/**
 * DEC-008: Membaca status `SECURE_CONNECTION` (default `0` / `false` agar LAN HTTP bekerja out-of-the-box).
 * Setel `SECURE_CONNECTION=1` untuk mewajibkan HTTPS/WSS + CA pinning secara ketat.
 */
export function isSecureConnectionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.SECURE_CONNECTION ?? '0').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * N1-10 / ND-04 / SEC-T35:
 * Verifikator rantai TLS ketat berbasis pin SHA-256 Root CA (`ca_fingerprint`):
 * 1. Memastikan SAN/CN cocok dengan hostname (`tls.checkServerIdentity`).
 * 2. Memverifikasi masa berlaku (notBefore/notAfter) setiap sertifikat dalam rantai.
 * 3. Memverifikasi tanda tangan kriptografis setiap tautan (child -> issuer) dan self-signature root CA.
 * 4. Memastikan SHA-256 DER root CA cocok secara constant-time dengan `pinnedCaFingerprint`.
 *    Setiap CA berbeda (termasuk CA publik OS sekalipun!) atau SAN salah WAJIB ditolak (fail-closed).
 */
export function verifyPinnedTlsChain(
  cert: DetailedPeerCertificate | PeerCertificate,
  hostname: string,
  pinnedCaFingerprint: string,
  nowMs: number = Date.now()
): Error | undefined {
  const expectedFp = normalizeProvisioningFingerprint(pinnedCaFingerprint);
  if (!expectedFp) {
    return new Error('[SEC-T35/ND-04] Pin CA fingerprint tidak valid atau kosong');
  }

  if (!cert || !cert.raw || cert.raw.length === 0) {
    return new Error('[SEC-T35/ND-04] Sertifikat peer TLS tidak tersedia');
  }

  // 1. Verifikasi identitas hostname / IP terhadap SAN/CN
  const identityErr = checkServerIdentity(hostname, cert as PeerCertificate);
  if (identityErr) {
    return new Error(`[SEC-T35/ND-04] Hostname/SAN TLS tidak cocok: ${identityErr.message}`);
  }

  // 2. Kumpulkan rantai sertifikat leaf -> intermediate* -> root
  const chain: X509Certificate[] = [];
  const seenDerHex = new Set<string>();
  let cursor: any = cert;
  for (let depth = 0; depth < MAX_CHAIN_DEPTH && cursor && cursor.raw; depth++) {
    const rawBuf = Buffer.isBuffer(cursor.raw) ? cursor.raw : Buffer.from(cursor.raw);
    const derHex = rawBuf.toString('hex');
    if (seenDerHex.has(derHex)) break;
    seenDerHex.add(derHex);

    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(rawBuf);
    } catch (err: any) {
      return new Error(`[SEC-T35/ND-04] Gagal mem-parsing X.509 dalam rantai: ${err?.message || err}`);
    }

    const validFromMs = Date.parse(x509.validFrom);
    const validToMs = Date.parse(x509.validTo);
    if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs) || nowMs < validFromMs || nowMs > validToMs) {
      return new Error(`[SEC-T35/ND-04] Sertifikat dalam rantai kedaluwarsa atau belum berlaku (${x509.subject})`);
    }

    chain.push(x509);
    const next = cursor.issuerCertificate;
    if (!next || next === cursor) break;
    cursor = next;
  }

  if (chain.length === 0) {
    return new Error('[SEC-T35/ND-04] Rantai sertifikat TLS kosong');
  }

  // 3. Verifikasi tanda tangan kriptografis seluruh tautan rantai
  for (let i = 0; i < chain.length - 1; i++) {
    const child = chain[i];
    const issuer = chain[i + 1];
    if (!child.verify(issuer.publicKey)) {
      return new Error(`[SEC-T35/ND-04] Tanda tangan rantai TLS tidak valid pada tautan ${i}`);
    }
  }

  const root = chain[chain.length - 1];
  if (!root.verify(root.publicKey)) {
    return new Error('[SEC-T35/ND-04] Root CA dalam rantai TLS tidak self-signed secara valid');
  }

  // 4. Cocokkan SHA-256 DER root CA dengan ca_fingerprint yang di-pin
  const actualFp = createHash('sha256').update(root.raw).digest('hex');
  if (!constantTimeEqualString(actualFp, expectedFp)) {
    return new Error(
      `[SEC-T35/ND-04] TLS CA fingerprint mismatch (diharapkan ${expectedFp.slice(0, 12)}..., diterima ${actualFp.slice(0, 12)}...)`
    );
  }

  return undefined;
}

/**
 * Agent HTTPS/WSS kustom dengan verifikasi TLS pin SEBELUM soket diserahkan ke HTTP/WS.
 * `createConnection` menunda pemanggilan `callback(null, socket)` hingga `secureConnect`
 * DAN `verifyPinnedTlsChain(getPeerCertificate(true), ...)` lulus penuh — sehingga nol byte
 * header/token perangkat pernah dikirim ke server dengan CA atau SAN yang tidak cocok.
 */
class PinnedCaHttpsAgent extends HttpsAgent {
  private readonly expectedFp: string;

  constructor(caFingerprint: string) {
    super({ keepAlive: false, rejectUnauthorized: false });
    this.expectedFp = caFingerprint;
  }

  override createConnection(options: any, callback?: (err: Error | null, socket?: any) => void): any {
    const targetHost = String(options.servername || options.host || options.hostname || '');
    const isIpHost = /^(\d{1,3}\.){3}\d{1,3}$/.test(targetHost) || targetHost.includes(':');
    const socket = tlsConnect({
      host: options.host || options.hostname,
      port: Number(options.port || 443),
      servername: isIpHost ? undefined : targetHost,
      rejectUnauthorized: false
    });

    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      if (err) {
        socket.destroy();
        if (typeof callback === 'function') {
          callback(err);
        } else {
          socket.emit('error', err);
        }
        return;
      }
      if (typeof callback === 'function') {
        callback(null, socket);
      }
    };

    socket.once('secureConnect', () => {
      const peerCert = socket.getPeerCertificate(true);
      const verifyErr = verifyPinnedTlsChain(peerCert, targetHost, this.expectedFp);
      if (verifyErr) {
        finish(verifyErr);
        return;
      }
      finish(null);
    });

    socket.once('error', (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    // Jika pemanggil memberikan callback (standar Node https.request & ws), return undefined
    // agar pemanggil menunggu hingga pin CA terverifikasi sebelum menulis 1 byte pun.
    if (typeof callback === 'function') {
      return undefined;
    }
    return socket;
  }
}

export function createPinnedHttpsAgent(caFingerprint: string): HttpsAgent {
  const normalized = normalizeProvisioningFingerprint(caFingerprint);
  if (!normalized) {
    throw new Error('[SEC-T35/ND-04] ca_fingerprint 64-hex wajib ada untuk koneksi HTTPS ter-pin');
  }
  return new PinnedCaHttpsAgent(normalized);
}

export function resolvePinnedCaFingerprint(
  store: HostStateStore,
  options: HostNetProxyOptions,
  requestHint?: string
): string {
  // Jika node sudah PAIRED dan menyimpan caFingerprint di identity.json, utamakan yang tersimpan
  const identity = store.getIdentity();
  const savedFp = normalizeProvisioningFingerprint(identity?.caFingerprint ?? identity?.ca_fingerprint);
  if (savedFp) {
    return savedFp;
  }
  const optFp = normalizeProvisioningFingerprint(options.caFingerprint ?? process.env.CA_FINGERPRINT);
  if (optFp) {
    return optFp;
  }
  return normalizeProvisioningFingerprint(requestHint);
}

function parseValidatedTargetUrl(
  rawUrl: string,
  allowedProtocols: Set<string>
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { ok: false, error: 'Target URL wajib diisi' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Format target URL tidak valid' };
  }
  if (!allowedProtocols.has(parsed.protocol.toLowerCase())) {
    return { ok: false, error: `Skema ${parsed.protocol} ditolak oleh gateway host (ND-04)` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Target URL tidak boleh mengandung kredensial' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Hostname target tidak valid' };
  }
  return { ok: true, url: parsed };
}

function sendProxyError(res: ServerResponse, statusCode: number, code: string, message: string): void {
  const payload = JSON.stringify({ error: message, code });
  applyBaseSecurityHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Signage-Proxy-Error': '1',
    'X-Signage-Proxy-Code': code,
    'Content-Length': Buffer.byteLength(payload)
  });
  res.end(payload);
}

function readRawBodyBuffer(req: IncomingMessage, maxBytes = 16 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error('Body proxy melebihi batas maksimum'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * N1-10: Handler `POST /__net/fetch` — meneruskan permintaan REST/media secara streaming
 * ke server CMS dengan verifikasi TLS pinned CA (`ca_fingerprint`).
 */
export async function handleHostNetFetch(
  req: IncomingMessage,
  res: ServerResponse,
  store: HostStateStore,
  options: HostNetProxyOptions = {}
): Promise<void> {
  const requireSecure = options.secureConnection ?? isSecureConnectionEnabled();
  const allowInsecure =
    options.allowInsecureNetProxy ??
    (!requireSecure || (process.env.NODE_ENV !== 'production' && process.env.SIGNAGE_ALLOW_INSECURE === '1'));

  const rawTarget = String(req.headers['x-signage-target-url'] || '').trim();
  const allowedProtos = allowInsecure ? new Set(['https:', 'http:']) : new Set(['https:']);
  const parsedTarget = parseValidatedTargetUrl(rawTarget, allowedProtos);
  if (!parsedTarget.ok) {
    sendProxyError(res, 400, 'invalid_target_url', parsedTarget.error);
    return;
  }

  const targetMethod = String(req.headers['x-signage-target-method'] || 'GET').trim().toUpperCase();
  if (!ALLOWED_METHODS.has(targetMethod)) {
    sendProxyError(res, 400, 'invalid_method', `Method ${targetMethod} tidak diizinkan`);
    return;
  }

  const forwardHeaders: Record<string, string> = {};
  const rawHeadersJson = req.headers['x-signage-target-headers'];
  if (typeof rawHeadersJson === 'string' && rawHeadersJson.trim()) {
    try {
      const parsed = JSON.parse(rawHeadersJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const lower = k.toLowerCase();
          if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
          if (typeof v === 'string') {
            forwardHeaders[k] = v;
          }
        }
      }
    } catch {
      sendProxyError(res, 400, 'invalid_target_headers', 'Header X-Signage-Target-Headers bukan JSON valid');
      return;
    }
  }

  const hintFp =
    typeof req.headers['x-signage-ca-fingerprint'] === 'string'
      ? req.headers['x-signage-ca-fingerprint']
      : undefined;

  let agent: HttpsAgent | undefined;
  const isHttps = parsedTarget.url.protocol === 'https:';
  if (isHttps) {
    const pinnedFp = resolvePinnedCaFingerprint(store, options, hintFp);
    if (!pinnedFp) {
      sendProxyError(
        res,
        502,
        'tls_pin_missing',
        '[SEC-T35/ND-04] ca_fingerprint belum dikonfigurasi; koneksi HTTPS ditolak (fail-closed)'
      );
      return;
    }
    agent = createPinnedHttpsAgent(pinnedFp);
  }

  const bodyBuf =
    targetMethod === 'GET' || targetMethod === 'HEAD'
      ? Buffer.alloc(0)
      : await readRawBodyBuffer(req);

  if (bodyBuf.length > 0 && !Object.keys(forwardHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    forwardHeaders['Content-Length'] = String(bodyBuf.length);
  }

  await new Promise<void>((resolveDone) => {
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const upstreamReq = requestFn(
      parsedTarget.url,
      {
        method: targetMethod,
        headers: forwardHeaders,
        agent,
        timeout: options.requestTimeoutMs ?? 30_000
      },
      (upstreamRes) => {
        applyBaseSecurityHeaders(res);
        const outHeaders: Record<string, string | string[]> = {
          'Cache-Control': 'no-store'
        };
        for (const h of ALLOWED_UPSTREAM_RESPONSE_HEADERS) {
          const val = upstreamRes.headers[h];
          if (val !== undefined) {
            outHeaders[h] = val;
          }
        }
        res.writeHead(upstreamRes.statusCode || 502, outHeaders);
        upstreamRes.pipe(res);
        upstreamRes.on('end', () => resolveDone());
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.end();
          resolveDone();
        });
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream request timeout'));
    });

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        const isPinErr = /SEC-T35|fingerprint|SAN|TLS|certificate|self-signed/i.test(err.message);
        sendProxyError(
          res,
          502,
          isPinErr ? 'tls_pin_mismatch' : 'upstream_error',
          err.message || 'Gagal menghubungi server upstream'
        );
      } else if (!res.writableEnded) {
        res.end();
      }
      resolveDone();
    });

    if (bodyBuf.length > 0) {
      upstreamReq.write(bodyBuf);
    }
    upstreamReq.end();
  });
}

/**
 * N1-10: Memasang proksi WebSocket loopback (`GET /__net/ws`) pada server HTTP host.
 * Koneksi upstream `wss://` wajib lolos verifikasi TLS pinned CA (`verifyPinnedTlsChain`).
 */
export function attachHostWsProxy(
  server: Server,
  store: HostStateStore,
  hostToken: string,
  getBoundPort: () => number,
  options: HostNetProxyOptions = {}
): { close: () => void } {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => {
      const first = protocols.values().next();
      return first.done ? false : first.value;
    }
  });

  const activeSockets = new Set<WebSocket>();

  const onUpgrade = (req: IncomingMessage, socket: any, head: Buffer) => {
    const boundPort = getBoundPort();
    const expectedHost = `${LOOPBACK_HOST}:${boundPort}`;
    const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (!rawHost || rawHost !== expectedHost) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const expectedOrigin = `http://${expectedHost}`;
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (rawOrigin && rawOrigin !== expectedOrigin) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const parsedUrl = new URL(req.url || '/', `http://${expectedHost}`);
    if (parsedUrl.pathname !== '/__net/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const tokenParam = parsedUrl.searchParams.get('token') || '';
    if (!tokenParam || !constantTimeEqualString(tokenParam, hostToken)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const targetParam = parsedUrl.searchParams.get('target') || '';
    const requireSecure = options.secureConnection ?? isSecureConnectionEnabled();
    const allowInsecure =
      options.allowInsecureNetProxy ??
      (!requireSecure || (process.env.NODE_ENV !== 'production' && process.env.SIGNAGE_ALLOW_INSECURE === '1'));
    const allowedWsProtos = allowInsecure ? new Set(['wss:', 'ws:']) : new Set(['wss:']);
    const validatedTarget = parseValidatedTargetUrl(targetParam, allowedWsProtos);
    if (!validatedTarget.ok) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const isWss = validatedTarget.url.protocol === 'wss:';
    const hintFp = parsedUrl.searchParams.get('ca_fingerprint') || undefined;
    let agent: HttpsAgent | undefined;
    if (isWss) {
      const pinnedFp = resolvePinnedCaFingerprint(store, options, hintFp);
      if (!pinnedFp) {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      agent = createPinnedHttpsAgent(pinnedFp);
    }

    const requestedProtocolsHeader = req.headers['sec-websocket-protocol'];
    const protocols =
      typeof requestedProtocolsHeader === 'string'
        ? requestedProtocolsHeader
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean)
        : [];

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      activeSockets.add(clientWs);

      const upstreamWs = new WebSocket(
        validatedTarget.url.toString(),
        protocols.length > 0 ? protocols : undefined,
        {
          agent,
          handshakeTimeout: options.requestTimeoutMs ?? 15_000
        }
      );
      activeSockets.add(upstreamWs);

      const pendingClientMsgs: Array<{ data: any; isBinary: boolean }> = [];

      upstreamWs.on('open', () => {
        for (const msg of pendingClientMsgs.splice(0)) {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(msg.data, { binary: msg.isBinary });
          }
        }
      });

      upstreamWs.on('message', (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });

      clientWs.on('message', (data, isBinary) => {
        if (upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
          pendingClientMsgs.push({ data, isBinary });
        }
      });

      upstreamWs.on('close', (code, reason) => {
        activeSockets.delete(upstreamWs);
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
          const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
          clientWs.close(safeCode, reason.toString('utf8').slice(0, 120));
        }
      });

      upstreamWs.on('error', (err) => {
        activeSockets.delete(upstreamWs);
        if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
          const reason = /SEC-T35|fingerprint|SAN|TLS/i.test(err.message)
            ? 'tls_pin_mismatch'
            : 'upstream_ws_error';
          clientWs.close(1008, reason);
        }
      });

      clientWs.on('close', (code, reason) => {
        activeSockets.delete(clientWs);
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
          upstreamWs.close(safeCode, reason.toString('utf8').slice(0, 120));
        }
      });

      clientWs.on('error', () => {
        activeSockets.delete(clientWs);
        upstreamWs.terminate();
      });
    });
  };

  server.on('upgrade', onUpgrade);

  return {
    close: () => {
      server.removeListener('upgrade', onUpgrade);
      for (const ws of activeSockets) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      wss.close();
    }
  };
}
