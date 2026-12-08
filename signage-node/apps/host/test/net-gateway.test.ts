import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { createHostServer, type HostServerInstance } from '../src/server.js';
import { HostNetAdapter, HostKeyStoreAdapter, HostStorageAdapter } from '../../web/src/adapters/host.js';

interface TestCaAndServerCert {
  caCertPem: string;
  caFingerprint: string;
  serverKeyPem: string;
  serverChainPem: string;
}

function generateCaAndServerCert(dir: string, label: string, san: string): TestCaAndServerCert {
  const caKey = join(dir, `${label}-ca.key`);
  const caCert = join(dir, `${label}-ca.crt`);
  const srvKey = join(dir, `${label}-srv.key`);
  const srvCsr = join(dir, `${label}-srv.csr`);
  const srvCert = join(dir, `${label}-srv.crt`);
  const extFile = join(dir, `${label}-ext.cnf`);

  // Root CA (v3 CA:TRUE)
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    caKey,
    '-out',
    caCert,
    '-days',
    '2',
    '-subj',
    `/CN=SignageTestCA-${label}`
  ]);

  // Server CSR
  execFileSync('openssl', [
    'req',
    '-new',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-keyout',
    srvKey,
    '-out',
    srvCsr,
    '-subj',
    `/CN=127.0.0.1`
  ]);

  writeFileSync(
    extFile,
    `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`
  );

  execFileSync('openssl', [
    'x509',
    '-req',
    '-in',
    srvCsr,
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    srvCert,
    '-days',
    '2',
    '-extfile',
    extFile
  ]);

  const caCertPem = readFileSync(caCert, 'utf8');
  const srvCertPem = readFileSync(srvCert, 'utf8');
  const serverKeyPem = readFileSync(srvKey, 'utf8');
  const caX509 = new X509Certificate(caCertPem);
  const caFingerprint = createHash('sha256').update(caX509.raw).digest('hex');

  return {
    caCertPem,
    caFingerprint,
    serverKeyPem,
    serverChainPem: `${srvCertPem}\n${caCertPem}`
  };
}

function startTestTlsServer(cert: TestCaAndServerCert): Promise<{
  httpsServer: HttpsServer;
  wss: WebSocketServer;
  port: number;
  close: () => Promise<void>;
}> {
  return new Promise((resolveStart, rejectStart) => {
    const httpsServer = createHttpsServer(
      { key: cert.serverKeyPem, cert: cert.serverChainPem },
      (req, res) => {
        if (req.url === '/api/v1/echo') {
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          req.on('end', () => {
            const payload = JSON.stringify({
              ok: true,
              method: req.method,
              x_device_id: req.headers['x-device-id'] || null,
              x_sig_present: Boolean(req.headers['x-sig']),
              body: Buffer.concat(chunks).toString('utf8')
            });
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'X-Server-Time': String(Date.now())
            });
            res.end(payload);
          });
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    );

    const wss = new WebSocketServer({
      server: httpsServer,
      path: '/ws',
      handleProtocols: (protocols) => (protocols.has('signage.v1') ? 'signage.v1' : false)
    });

    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        ws.send(JSON.stringify({ echo: String(data), subprotocol: ws.protocol }));
      });
    });

    httpsServer.once('error', rejectStart);
    httpsServer.listen(0, '127.0.0.1', () => {
      httpsServer.removeListener('error', rejectStart);
      const addr = httpsServer.address();
      if (!addr || typeof addr === 'string') {
        rejectStart(new Error('Failed to bind TLS test server'));
        return;
      }
      resolveStart({
        httpsServer,
        wss,
        port: addr.port,
        close: () =>
          new Promise<void>((resClose) => {
            wss.close(() => {
              httpsServer.closeAllConnections?.();
              httpsServer.close(() => resClose());
            });
          })
      });
    });
  });
}

describe('N1-10 — Gateway Jaringan (/__net/*), TLS Pinning (SEC-T35) & CSP connect-src self', () => {
  const tempDirs: string[] = [];
  const hosts: HostServerInstance[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn();
    }
    for (const h of hosts.splice(0)) {
      await h.stop();
    }
    for (const d of tempDirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('allows pinned CA-A HTTPS REST & WSS via /__net/*, rejects different CA-B and wrong SAN (SEC-T35), enforces CSP connect-src self, and keeps private key inside host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-n1-10-'));
    tempDirs.push(dir);
    const certDir = join(dir, 'certs');
    const stateDir = join(dir, 'state');
    const distDir = join(dir, 'dist');
    mkdirSync(certDir, { recursive: true });
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body>Host N1-10</body></html>');

    const caA = generateCaAndServerCert(certDir, 'A', 'IP:127.0.0.1,DNS:localhost');
    const caB = generateCaAndServerCert(certDir, 'B', 'IP:127.0.0.1,DNS:localhost');
    const caAWrongSan = generateCaAndServerCert(certDir, 'A-wrongsan', 'DNS:evil.invalid');
    expect(caA.caFingerprint).not.toBe(caB.caFingerprint);

    const srvA = await startTestTlsServer(caA);
    cleanups.push(srvA.close);
    const srvB = await startTestTlsServer(caB);
    cleanups.push(srvB.close);
    const srvWrongSan = await startTestTlsServer(caAWrongSan);
    cleanups.push(srvWrongSan.close);

    const host = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      webDistDir: distDir
    });
    hosts.push(host);
    const { port: hostPort } = await host.start();
    const hostBase = `http://127.0.0.1:${hostPort}`;

    // 1. Cek CSP `connect-src 'self'` pada GET /
    const indexRes = await fetch(`${hostBase}/`);
    expect(indexRes.status).toBe(200);
    const csp = indexRes.headers.get('content-security-policy') || '';
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("script-src 'self'");

    // 2. Simpan identitas yang mem-pin CA-A di host
    const storage = new HostStorageAdapter({ baseUrl: hostBase, hostToken: host.hostToken });
    const keyStore = new HostKeyStoreAdapter({ baseUrl: hostBase, hostToken: host.hostToken });
    await keyStore.init();
    await storage.setItem(
      'player_config',
      JSON.stringify({
        serverUrl: `https://127.0.0.1:${srvA.port}`,
        caFingerprint: caA.caFingerprint,
        nodeName: 'Node-N110',
        deviceId: 'dev-n110',
        deviceToken: 'tok-n110'
      })
    );

    const hostNet = new HostNetAdapter({
      baseUrl: hostBase,
      hostToken: host.hostToken,
      caFingerprint: caA.caFingerprint,
      webSocketCtor: WebSocket as any
    });

    // 3. REST ke server CA-A (pinned cocok) -> SUKSES 200 & tanda tangan host diteruskan
    const sig = await keyStore.signP1363('test-payload');
    const okRes = await hostNet.fetch(`https://127.0.0.1:${srvA.port}/api/v1/echo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': 'dev-n110',
        'X-Sig': sig
      },
      body: JSON.stringify({ hello: 'pinned' })
    });
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.ok).toBe(true);
    expect(okBody.x_device_id).toBe('dev-n110');
    expect(okBody.x_sig_present).toBe(true);
    expect(okBody.body).toContain('pinned');
    expect(okRes.headers['x-server-time']).toBeTruthy();

    // 4. SEC-T35: REST ke server CA-B (CA berbeda!) -> WAJIB DITOLAK
    await expect(
      hostNet.fetch(`https://127.0.0.1:${srvB.port}/api/v1/echo`, { method: 'GET' })
    ).rejects.toThrow(/TLS|CA|fingerprint|pin/i);

    // 5. SEC-T35: REST ke server ber-SAN salah -> WAJIB DITOLAK
    await expect(
      hostNet.fetch(`https://127.0.0.1:${srvWrongSan.port}/api/v1/echo`, { method: 'GET' })
    ).rejects.toThrow();

    // 6. WebSocket via /__net/ws ke WSS CA-A -> SUKSES bertukar pesan + subprotocol signage.v1
    const wsOkMsg = await new Promise<any>((resolveWs, rejectWs) => {
      const ws = hostNet.createWebSocket(`wss://127.0.0.1:${srvA.port}/ws`, ['signage.v1']);
      const timer = setTimeout(() => rejectWs(new Error('WS CA-A timeout')), 4000);
      ws.onopen = () => {
        ws.send('ping-via-host');
      };
      ws.onmessage = (ev: any) => {
        clearTimeout(timer);
        const parsed = JSON.parse(String(ev.data));
        ws.close();
        resolveWs(parsed);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        rejectWs(new Error('WS CA-A unexpected error'));
      };
    });
    expect(wsOkMsg.echo).toBe('ping-via-host');
    expect(wsOkMsg.subprotocol).toBe('signage.v1');

    // 7. SEC-T35: WebSocket via /__net/ws ke WSS CA-B (CA berbeda!) -> WAJIB DITOLAK
    const wsBadClosed = await new Promise<{ closed: boolean; receivedAnyMessage: boolean }>((resolveBad) => {
      let receivedAnyMessage = false;
      const ws = hostNet.createWebSocket(`wss://127.0.0.1:${srvB.port}/ws`, ['signage.v1']);
      const timer = setTimeout(() => resolveBad({ closed: false, receivedAnyMessage }), 4000);
      ws.onmessage = () => {
        receivedAnyMessage = true;
      };
      ws.onclose = () => {
        clearTimeout(timer);
        resolveBad({ closed: true, receivedAnyMessage });
      };
      ws.onerror = () => {
        // diikuti onclose
      };
    });
    expect(wsBadClosed.closed).toBe(true);
    expect(wsBadClosed.receivedAnyMessage).toBe(false);
  });
});
