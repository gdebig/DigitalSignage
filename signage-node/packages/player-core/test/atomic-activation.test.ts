import { describe, it, expect, afterEach } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signManifestObject, signP1363, type Manifest } from '@signage/protocol';
import { ClockManager, SignerManager, SyncEngine } from '../src/index.js';
import { createHostServer } from '../../../apps/host/src/server.js';
import { HostStorageAdapter } from '../../../apps/web/src/adapters/host.js';

describe('N1-4 — Aktivasi Atomik (manifests/active.json & active.prev.json), Rollback & Kebijakan Skip/Kritis', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  const serverKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const serverJwk = createPublicKey(serverKeys.publicKey).export({ format: 'jwk' });

  const deviceKeys = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

  const mockKeyStore = {
    getPublicKeyJwk: async () => deviceJwk,
    signP1363: async (data: string | Uint8Array) => signP1363(deviceKeys.privateKey, data)
  };

  function makeSignedManifest(
    version: string,
    items: Manifest['items'],
    assets: Manifest['assets'],
    root = 'pl-root'
  ): Manifest {
    return signManifestObject(
      serverKeys.privateKey,
      {
        version,
        screen: { name: 'Node-N14', orientation: 'landscape', timezone: 'Asia/Jakarta' },
        root,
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
        keys: [{ kid: 'srv-n14', jwk: serverJwk }]
      },
      'srv-n14'
    );
  }

  async function startTempHost(stateDir?: string) {
    const dir = stateDir || mkdtempSync(join(tmpdir(), 'signage-n14-state-'));
    if (!stateDir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const distDir = mkdtempSync(join(tmpdir(), 'signage-n14-dist-'));
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }));
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body>OK</body></html>');

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir: dir, webDistDir: distDir });
    const addr = await host.start();
    return { host, addr, stateDir: dir };
  }

  it('menyimpan manifests/active.json & active.prev.json atomik (0600) dan pulih otomatis ke active.prev.json saat putus daya / korupsi aktivasi', async () => {
    const { host: host1, addr: addr1, stateDir } = await startTempHost();
    const storage1 = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr1.port}`,
      hostToken: host1.hostToken
    });

    const b1 = Buffer.from('asset-v1-bytes');
    const sha1 = createHash('sha256').update(b1).digest('hex');
    const b2 = Buffer.from('asset-v2-bytes');
    const sha2 = createHash('sha256').update(b2).digest('hex');

    const mV1 = makeSignedManifest(
      'v1',
      {
        'pl-root': { id: 'pl-root', type: 'playlist', priority: 0, children: ['i1'] },
        i1: { id: 'i1', type: 'image', priority: 1, asset_id: 'a1', duration: 10 }
      },
      { a1: { url: '/api/v1/player/assets/a1', size: b1.length, sha256: sha1, mime: 'image/png' } }
    );
    const mV2 = makeSignedManifest(
      'v2',
      {
        'pl-root': { id: 'pl-root', type: 'playlist', priority: 0, children: ['i2'] },
        i2: { id: 'i2', type: 'image', priority: 1, asset_id: 'a2', duration: 10 }
      },
      { a2: { url: '/api/v1/player/assets/a2', size: b2.length, sha256: sha2, mime: 'image/png' } }
    );

    const dataMap: Record<string, Buffer> = {
      '/api/v1/player/assets/a1': b1,
      '/api/v1/player/assets/a2': b2
    };
    let currentManifest = mV1;
    const net = {
      fetch: async (url: string) => {
        if (url.includes('/manifest')) {
          return {
            status: 200,
            headers: { etag: `W/"${currentManifest.version}"` },
            json: async () => currentManifest,
            text: async () => JSON.stringify(currentManifest),
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const p = new URL(url).pathname;
        const buf = dataMap[p];
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        return {
          status: 206,
          headers: { 'content-range': `bytes 0-${buf.length - 1}/${buf.length}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const clock = new ClockManager();
    const signer = new SignerManager(mockKeyStore, clock, 'dev-n14', 'tok-n14');
    signer.setServerSigningKeys([{ kid: 'srv-n14', jwk: serverJwk }]);
    const telemetry = { recordEvent: async () => {} } as any;

    const sync1 = new SyncEngine(net as any, storage1, signer, telemetry, 'https://cms.local', {}, clock, {
      chunkRetryBaseMs: 5
    });

    // Aktivasi v1 -> manifests/active.json tercipta (0600)
    expect(await sync1.syncManifest()).toBe(true);
    const activePath = join(stateDir, 'manifests', 'active.json');
    const prevPath = join(stateDir, 'manifests', 'active.prev.json');
    expect(existsSync(activePath)).toBe(true);
    expect(statSync(activePath).mode & 0o777).toBe(0o600);

    // Aktivasi v2 -> v1 berpindah atomik ke manifests/active.prev.json, v2 menjadi active.json
    currentManifest = mV2;
    expect(await sync1.syncManifest()).toBe(true);
    expect(existsSync(prevPath)).toBe(true);
    expect(statSync(prevPath).mode & 0o777).toBe(0o600);

    await host1.stop();

    // Simulasikan putus daya saat aktivasi: active.json & active.json.bak keduanya terpotong/korup
    writeFileSync(activePath, '{"version":"v2-corrupted', { mode: 0o600 });
    writeFileSync(`${activePath}.bak`, '{"broken": true', { mode: 0o600 });

    // Boot ulang host2 + SyncEngine2 -> wajib otomatis memulihkan v1 dari manifests/active.prev.json!
    const { host: host2, addr: addr2 } = await startTempHost(stateDir);
    cleanups.push(() => host2.stop());
    const storage2 = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr2.port}`,
      hostToken: host2.hostToken
    });

    const activatedVersions: string[] = [];
    const sync2 = new SyncEngine(
      net as any,
      storage2,
      signer,
      telemetry,
      'https://cms.local',
      { onManifestActivated: (m) => activatedVersions.push(m.version) },
      clock
    );
    await sync2.init();

    expect(sync2.getActiveManifest()?.version).toBe('v1');
    expect(activatedVersions).toContain('v1');

    // Simulasikan aktivasi v2 lagi lalu rollback eksplisit ke v1
    currentManifest = mV2;
    expect(await sync2.syncManifest()).toBe(true);
    expect(sync2.getActiveManifest()?.version).toBe('v2');

    const rolledBack = await sync2.rollbackToPreviousManifest();
    expect(rolledBack).toBe(true);
    expect(sync2.getActiveManifest()?.version).toBe('v1');
  });

  it('aset non-kritis gagal 3x -> item dilewati (asset_fail + entry_skipped) dan manifest tetap aktif; item kritis gagal 3x -> menahan aktivasi', async () => {
    const { host, addr } = await startTempHost();
    cleanups.push(() => host.stop());
    const storage = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      hostToken: host.hostToken
    });

    const okBuf = Buffer.from('good-item-data');
    const okSha = createHash('sha256').update(okBuf).digest('hex');
    const badSha = createHash('sha256').update('missing-item-data').digest('hex');

    // Manifest v1: playlist dengan 1 item baik + 1 item non-kritis yang asetnya gagal terus (HTTP 500)
    const mPartial = makeSignedManifest(
      'v-partial',
      {
        'pl-root': { id: 'pl-root', type: 'playlist', priority: 0, children: ['i-ok', 'i-bad'] },
        'i-ok': { id: 'i-ok', type: 'image', priority: 1, asset_id: 'a-ok', duration: 10 },
        'i-bad': { id: 'i-bad', type: 'image', priority: 1, asset_id: 'a-bad', duration: 10 }
      },
      {
        'a-ok': { url: '/api/v1/player/assets/ok', size: okBuf.length, sha256: okSha, mime: 'image/png' },
        'a-bad': { url: '/api/v1/player/assets/bad', size: 128, sha256: badSha, mime: 'image/png' }
      }
    );

    // Manifest v2: memiliki item KRITIS yang gagal 3x -> harus menahan aktivasi!
    const mCritical = makeSignedManifest(
      'v-critical-fail',
      {
        'pl-root': { id: 'pl-root', type: 'playlist', priority: 0, children: ['i-ok', 'i-crit'] },
        'i-ok': { id: 'i-ok', type: 'image', priority: 1, asset_id: 'a-ok', duration: 10 },
        'i-crit': {
          id: 'i-crit',
          type: 'image',
          priority: 1,
          asset_id: 'a-bad',
          duration: 10,
          meta: { critical: true }
        }
      },
      {
        'a-ok': { url: '/api/v1/player/assets/ok', size: okBuf.length, sha256: okSha, mime: 'image/png' },
        'a-bad': { url: '/api/v1/player/assets/bad', size: 128, sha256: badSha, mime: 'image/png' }
      }
    );

    const events: Array<{ kind: string; detail: any }> = [];
    const telemetry = {
      recordEvent: async (kind: string, detail: any) => {
        events.push({ kind, detail });
      }
    } as any;

    let currentManifest = mPartial;
    let badHits = 0;
    const net = {
      fetch: async (url: string) => {
        if (url.includes('/manifest')) {
          return {
            status: 200,
            headers: { etag: `W/"${currentManifest.version}"` },
            json: async () => currentManifest,
            text: async () => JSON.stringify(currentManifest),
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        if (url.includes('/assets/bad')) {
          badHits++;
          return {
            status: 500,
            headers: {},
            json: async () => ({}),
            text: async () => 'server error',
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const ab = okBuf.buffer.slice(okBuf.byteOffset, okBuf.byteOffset + okBuf.byteLength);
        return {
          status: 206,
          headers: { 'content-range': `bytes 0-${okBuf.length - 1}/${okBuf.length}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const clock = new ClockManager();
    const signer = new SignerManager(mockKeyStore, clock, 'dev-skip', 'tok-skip');
    signer.setServerSigningKeys([{ kid: 'srv-n14', jwk: serverJwk }]);

    const sync = new SyncEngine(net as any, storage, signer, telemetry, 'https://cms.local', {}, clock, {
      chunkMaxRetries: 0,
      chunkRetryBaseMs: 2,
      assetMaxAttempts: 3
    });

    // 1. Aset non-kritis gagal 3x -> i-bad dilewati, manifest v-partial TETAP aktif dengan i-ok
    expect(await sync.syncManifest()).toBe(true);
    expect(badHits).toBe(3);
    expect(sync.getActiveManifest()?.version).toBe('v-partial');
    expect(sync.getActiveManifest()?.items['pl-root'].children).toEqual(['i-ok']);
    expect(events.some((e) => e.kind === 'asset_fail')).toBe(true);
    expect(events.some((e) => e.kind === 'entry_skipped' && e.detail?.item_id === 'i-bad')).toBe(true);

    // 2. Item kritis gagal 3x -> aktivasi DITAHAN, manifest tetap v-partial!
    currentManifest = mCritical;
    badHits = 0;
    expect(await sync.syncManifest()).toBe(false);
    expect(badHits).toBe(3);
    expect(sync.getActiveManifest()?.version).toBe('v-partial');
  });
});
