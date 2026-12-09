import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { signManifestObject, type Manifest } from '../../../packages/protocol/src/index.js';
import {
  ClockManager,
  SyncEngine,
  SignerManager,
  TelemetryManager,
  runFirstBootProvisioning,
  renderPairingQrSvg,
  type NetAdapter,
  type FetchResponse
} from '../../../packages/player-core/src/index.js';
import {
  HostKeyStoreAdapter,
  HostStorageAdapter,
  HostDeviceInfoAdapter,
  fetchHostProvisioning
} from '../../web/src/adapters/host.ts';
import { createHostServer, type HostServerInstance } from '../src/server.js';
import {
  loadProvisioningConfig,
  parseAvahiBrowseOutput
} from '../src/provisioning.js';
import { buildApp } from '../../../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../../../signage-server/apps/server/src/config/index.js';

const VALID_CA_FP = 'a1'.repeat(32);

function makeNodeNetAdapter(): NetAdapter {
  return {
    async fetch(url, init) {
      const res = await fetch(url, {
        method: init?.method || 'GET',
        headers: init?.headers,
        body: init?.body as any
      });
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      return {
        ok: res.ok,
        status: res.status,
        headers,
        text: () => res.text(),
        json: () => res.json(),
        arrayBuffer: () => res.arrayBuffer()
      };
    },
    createWebSocket() {
      throw new Error('Not needed');
    }
  };
}

function makeSignedManifest(
  privPem: string,
  pubJwk: JsonWebKey,
  assets: Manifest['assets'],
  items: Manifest['items'],
  version = 'm-first-boot-1',
  serial = 1
): Manifest {
  return signManifestObject(
    privPem,
    {
      version,
      serial,
      screen: { name: 'Node-N18', orientation: 'landscape', timezone: 'Asia/Jakarta' },
      root: 'pl-1',
      items,
      assets,
      pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
      policy: {
        domain_allowlist: [],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 80,
        free_space_min: '10%'
      },
      keys: [{ kid: 'srv-k1', jwk: pubJwk }]
    } as any,
    'srv-k1'
  );
}

describe('N1-8 Provisioning & first boot', () => {
  const tempDirs: string[] = [];
  const hosts: HostServerInstance[] = [];
  const serversToClose: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    for (const h of hosts.splice(0)) {
      await h.stop();
    }
    for (const s of serversToClose.splice(0)) {
      await s.close();
    }
    for (const d of tempDirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('reads boot/state/env provisioning config with strict HTTPS/CA validation, parses mDNS _signage._tcp, and exposes ND-10 GET /__provisioning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-n1-8-cfg-'));
    tempDirs.push(dir);
    const bootFile = join(dir, 'boot-signage-node.json');
    const stateDir = join(dir, 'state');

    // 1. Uji parser avahi-browse -ptr _signage._tcp
    const avahiSample = [
      '+;eth0;IPv4;Signage Main;_signage._tcp;local',
      '=;eth0;IPv4;Signage Main;_signage._tcp;local;signage-lan.local;192.168.10.20;443;"path=/"',
      '=;eth0;IPv4;Signage Alt;_signage._tcp;local;signage-alt.local;192.168.10.21;8443;""'
    ].join('\n');
    const parsedMdns = parseAvahiBrowseOutput(avahiSample);
    expect(parsedMdns).toEqual(['https://signage-lan.local', 'https://signage-alt.local:8443']);

    // 2. Uji prioritas boot file + penolakan URL http:// pada produksi (ND-04) + penggabungan mDNS
    writeFileSync(
      bootFile,
      JSON.stringify({
        server_urls: ['http://insecure.local', 'https://cms-primary.local', 'https://cms-backup.local:8443/'],
        ca_fingerprint: `sha256:${VALID_CA_FP.match(/../g)!.join(':').toUpperCase()}`,
        enrollment_token: 'enroll-tok-123',
        node_name_prefix: 'LobbyScreen'
      })
    );

    const cfg = await loadProvisioningConfig({
      stateDir,
      bootConfigPath: bootFile,
      allowInsecure: false,
      mdnsDiscoverer: async () => ['https://cms-primary.local', 'https://mdns-found.local:8443']
    });

    expect(cfg.source).toBe('boot_file');
    expect(cfg.server_urls).toEqual([
      'https://cms-primary.local',
      'https://cms-backup.local:8443',
      'https://mdns-found.local:8443'
    ]);
    expect(cfg.ca_fingerprint).toBe(VALID_CA_FP);
    expect(cfg.enrollment_token).toBe('enroll-tok-123');
    expect(cfg.node_name_prefix).toBe('LobbyScreen');
    expect(cfg.suggested_node_name.startsWith('LobbyScreen-')).toBe(true);

    // 3. Ekspos lewat host GET /__provisioning (dilindungi ND-10; mode secureConnection: true menolak http://)
    const host = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      bootConfigPath: bootFile,
      secureConnection: true,
      mdnsDiscoverer: async () => ['https://mdns-found.local:8443']
    });
    hosts.push(host);
    const { port } = await host.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const unauth = await fetch(`${baseUrl}/__provisioning`);
    expect(unauth.status).toBe(403);

    const fetched = await fetchHostProvisioning({ baseUrl, hostToken: host.hostToken });
    expect(fetched).not.toBeNull();
    expect(fetched!.server_urls).toEqual([
      'https://cms-primary.local',
      'https://cms-backup.local:8443',
      'https://mdns-found.local:8443'
    ]);
    expect(fetched!.ca_fingerprint).toBe(VALID_CA_FP);
    expect(fetched!.node_name_prefix).toBe('LobbyScreen');
  });

  it('zero-keyboard first boot: shows Waiting for server with attempted URLs when unreachable, then auto-registers with QR+code, pairs via CMS, and boots straight to playback next boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-n1-8-e2e-'));
    tempDirs.push(dir);
    const stateDir = join(dir, 'node-state');
    const serverDataDir = join(dir, 'server-data');

    // 1. Jalankan signage-server nyata
    const srvConfig = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: serverDataDir,
      COOKIE_SECRET: 'n1-8-cookie-secret-minimum-32-chars'
    });
    const app = buildApp(srvConfig);
    serversToClose.push({
      close: async () => {
        (app as any).realtimeService?.close();
        app.server?.closeAllConnections?.();
        await app.close();
      }
    });
    const serverAddress = await app.listen({ host: '127.0.0.1', port: 0 });

    // Login admin untuk memasangkan layar dari CMS
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    expect(loginRes.statusCode).toBe(200);
    const cookieVal = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrfToken = loginRes.json().csrf_token as string;
    const cmsHeaders = { cookie: `__Host-session=${cookieVal}`, 'x-csrf-token': csrfToken };

    // 2. Jalankan host node dengan berkas provisioning
    const bootFile = join(dir, 'signage-node.json');
    const unreachableUrl = 'http://127.0.0.1:1';
    writeFileSync(
      bootFile,
      JSON.stringify({
        server_urls: [unreachableUrl],
        ca_fingerprint: VALID_CA_FP,
        node_name_prefix: 'Kiosk'
      })
    );

    const host = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      bootConfigPath: bootFile,
      allowInsecureProvisioning: true
    });
    hosts.push(host);
    const { port } = await host.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const net = makeNodeNetAdapter();
    const keyStore = new HostKeyStoreAdapter({ baseUrl, hostToken: host.hostToken });
    await keyStore.init();
    const storage = new HostStorageAdapter({ baseUrl, hostToken: host.hostToken });
    const deviceInfo = new HostDeviceInfoAdapter({ baseUrl, hostToken: host.hostToken });

    // 2a. Saat server tak terjangkau -> status waiting_server + daftar URL yang dicoba
    const provUnreachable = await fetchHostProvisioning({ baseUrl, hostToken: host.hostToken });
    const waitResult = await runFirstBootProvisioning({
      provisioning: provUnreachable!,
      net,
      keyStore,
      deviceInfo
    });
    expect(waitResult.status).toBe('waiting_server');
    if (waitResult.status === 'waiting_server') {
      expect(waitResult.attemptedUrls).toEqual([unreachableUrl]);
    }

    // 2b. Tambahkan URL server nyata -> otomatis register tanpa keyboard dan hasilkan kode + QR SVG
    writeFileSync(
      bootFile,
      JSON.stringify({
        server_urls: [unreachableUrl, serverAddress],
        ca_fingerprint: VALID_CA_FP,
        node_name_prefix: 'Kiosk'
      })
    );
    const provLive = await fetchHostProvisioning({ baseUrl, hostToken: host.hostToken });
    const pairStart = await runFirstBootProvisioning({
      provisioning: provLive!,
      net,
      keyStore,
      deviceInfo
    });
    expect(pairStart.status).toBe('pairing');
    if (pairStart.status !== 'pairing') return;

    expect(pairStart.serverUrl).toBe(serverAddress);
    expect(pairStart.pairingCode.length).toBeGreaterThanOrEqual(6);
    expect(pairStart.nodeName.startsWith('Kiosk-')).toBe(true);
    const qrSvg = renderPairingQrSvg(pairStart.qrPayload);
    expect(qrSvg.startsWith('<svg')).toBe(true);
    expect(qrSvg).toContain('</svg>');

    // 2c. Admin CMS memasangkan layar memakai kode pairing
    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: cmsHeaders,
      payload: {
        code: pairStart.pairingCode
      }
    });
    expect(pairRes.statusCode).toBe(200);

    // Node polling selesai & menerima device_token + server_signing_keys
    const pollRes = await net.fetch(`${serverAddress}/api/v1/player/pairing/${pairStart.deviceId}`, {
      method: 'GET',
      headers: { Authorization: `Poll ${pairStart.pollToken}` }
    });
    const pollData = await pollRes.json();
    expect(pollData.status).toBe('paired');
    expect(pollData.device_token).toBeTruthy();

    await storage.setItem(
      'player_config',
      JSON.stringify({
        serverUrl: pairStart.serverUrl,
        caFingerprint: VALID_CA_FP,
        nodeName: pairStart.nodeName,
        deviceId: pairStart.deviceId,
        deviceToken: pollData.device_token,
        serverSigningKeys: pollData.server_signing_keys,
        pinVerifier: pairStart.pinVerifier
      })
    );

    // 2d. Boot berikutnya (host restart) langsung memiliki identitas di disk -> langsung tayang tanpa setup
    await host.stop();
    const host2 = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      bootConfigPath: bootFile,
      allowInsecureProvisioning: true
    });
    hosts.push(host2);
    const { port: port2 } = await host2.start();
    const storage2 = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${port2}`,
      hostToken: host2.hostToken
    });
    const persisted = JSON.parse((await storage2.getItem('player_config')) || 'null');
    expect(persisted?.deviceId).toBe(pairStart.deviceId);
    expect(persisted?.deviceToken).toBe(pollData.device_token);
  });

  it('first boot activates playback immediately after the first playlist item asset finishes while remaining assets download in background', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-n1-8-early-'));
    tempDirs.push(dir);

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir: dir });
    hosts.push(host);
    const { port } = await host.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    const keyStore = new HostKeyStoreAdapter({ baseUrl, hostToken: host.hostToken });
    await keyStore.init();
    const storage = new HostStorageAdapter({ baseUrl, hostToken: host.hostToken });

    const serverKeys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(serverKeys.publicKey).export({ format: 'jwk' }) as JsonWebKey;

    const bytes1 = Buffer.from('first-slide-image-content-fast');
    const bytes2 = Buffer.from('second-slide-video-content-slow');
    const sha1 = createHash('sha256').update(bytes1).digest('hex');
    const sha2 = createHash('sha256').update(bytes2).digest('hex');

    const manifest = makeSignedManifest(
      serverKeys.privateKey,
      pubJwk,
      {
        'a-1': { url: '/media/first.jpg', sha256: sha1, size: bytes1.length, mime: 'image/jpeg' },
        'a-2': { url: '/media/second.mp4', sha256: sha2, size: bytes2.length, mime: 'video/mp4' }
      },
      {
        'pl-1': { id: 'pl-1', type: 'playlist', children: ['item-1', 'item-2'], priority: 10 },
        'item-1': { id: 'item-1', type: 'image', asset_id: 'a-1', duration_ms: 5000, priority: 10 },
        'item-2': { id: 'item-2', type: 'video', asset_id: 'a-2', duration_ms: 10000, priority: 10 }
      }
    );

    let releaseSecondAsset!: () => void;
    const secondAssetGate = new Promise<void>((r) => {
      releaseSecondAsset = r;
    });
    let secondAssetRequested!: () => void;
    const secondAssetStarted = new Promise<void>((r) => {
      secondAssetRequested = r;
    });

    const mockNet: NetAdapter = {
      async fetch(url, init): Promise<FetchResponse> {
        if (url.endsWith('/api/v1/player/manifest')) {
          return {
            ok: true,
            status: 200,
            headers: { etag: 'W/"m-first-boot-1"' },
            text: async () => JSON.stringify(manifest),
            json: async () => manifest,
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const sliceFor = (buf: Buffer) => {
          const range = init?.headers?.['Range'] || init?.headers?.['range'];
          if (range && range.startsWith('bytes=')) {
            const [s, e] = range.slice(6).split('-').map(Number);
            const sub = buf.subarray(s, Math.min(e + 1, buf.length));
            return {
              ok: true,
              status: 206,
              headers: { 'content-range': `bytes ${s}-${s + sub.length - 1}/${buf.length}` },
              text: async () => '',
              json: async () => ({}),
              arrayBuffer: async () => sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength)
            };
          }
          return {
            ok: true,
            status: 200,
            headers: {},
            text: async () => '',
            json: async () => ({}),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          };
        };

        if (url.includes('/media/first.jpg')) {
          return sliceFor(bytes1);
        }
        if (url.includes('/media/second.mp4')) {
          secondAssetRequested();
          await secondAssetGate;
          return sliceFor(bytes2);
        }
        return {
          ok: false,
          status: 404,
          headers: {},
          text: async () => '',
          json: async () => ({}),
          arrayBuffer: async () => new ArrayBuffer(0)
        };
      },
      createWebSocket() {
        throw new Error('Not needed');
      }
    };

    const clock = new ClockManager();
    const signer = new SignerManager(keyStore, clock, 'dev-first-boot', 'tok-1');
    await signer.pinServerSigningKeys(manifest.keys!, storage);
    const telemetry = new TelemetryManager(mockNet, storage, signer, {
      getPlatform: () => 'linux',
      getMode: () => 'host',
      getAppVersion: () => '1.0.0',
      getCapabilities: () => ({ video: ['h264'], max_resolution: '1920x1080' }),
      getMetrics: async () => ({ cpu: 5, mem: 10, free_bytes: 1024 * 1024 * 1024 })
    }, 'http://server.local');

    const activations: Array<{ children: string[] }> = [];
    let syncError: Error | null = null;
    const sync = new SyncEngine(mockNet, storage, signer, telemetry, 'http://server.local', {
      onManifestActivated: (m) => {
        const root = m.items[m.root];
        activations.push({ children: [...(root?.children || [])] });
      },
      onSyncError: (err) => {
        syncError = err;
      }
    });

    const syncPromise = sync.syncManifest();

    // Tunggu sampai unduhan aset kedua mulai tertahan — pada titik ini aset pertama harus sudah memicu aktivasi dini!
    await Promise.race([
      secondAssetStarted,
      syncPromise.then(() => {
        if (syncError) throw syncError;
      })
    ]);
    // Beri sedikit waktu agar callback aktivasi dini sempat berjalan
    for (let i = 0; i < 20 && activations.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(activations.length).toBe(1);
    expect(activations[0].children).toEqual(['item-1']);

    // Lepaskan aset kedua -> setelah selesai, aktivasi penuh terjadi dengan kedua item
    releaseSecondAsset();
    const ok = await syncPromise;
    expect(ok).toBe(true);
    expect(activations.length).toBe(2);
    expect(activations[1].children).toEqual(['item-1', 'item-2']);
    expect(await storage.hasAsset(sha1)).toBe(true);
    expect(await storage.hasAsset(sha2)).toBe(true);
  });
});
