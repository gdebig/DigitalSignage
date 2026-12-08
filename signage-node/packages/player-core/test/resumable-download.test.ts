import { describe, it, expect, afterEach } from 'vitest';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  signManifestObject,
  signP1363,
  type Manifest
} from '@signage/protocol';
import {
  ClockManager,
  SignerManager,
  SyncEngine,
  DOWNLOAD_CHUNK_SIZE_BYTES
} from '../src/index.js';
import { createHostServer } from '../../../apps/host/src/server.js';
import { HostStorageAdapter } from '../../../apps/web/src/adapters/host.js';

describe('N1-3 — Unduhan Resumable 8 MiB, Retry Backoff, Paralelisme, 93 MB Heap < 100 MB & GC 24 Jam (T-24)', () => {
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
    assets: Manifest['assets'],
    downloadParallel = 2
  ): Manifest {
    const assetIds = Object.keys(assets);
    const items: Manifest['items'] = {};
    for (let i = 0; i < assetIds.length; i++) {
      items[`item-${i}`] = {
        id: `item-${i}`,
        type: 'video',
        asset_id: assetIds[i],
        priority: 1,
        duration: 15
      };
    }
    if (assetIds.length === 0) {
      items['item-0'] = { id: 'item-0', type: 'image', priority: 1, duration: 10 };
    }
    return signManifestObject(
      serverKeys.privateKey,
      {
        version,
        screen: { name: 'Node-N13', orientation: 'landscape', timezone: 'Asia/Jakarta' },
        root: Object.keys(items)[0],
        items,
        assets,
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        policy: {
          domain_allowlist: [],
          heartbeat_s: 30,
          download_parallel: downloadParallel,
          download_window: null,
          volume: 80,
          free_space_min: '10%'
        },
        keys: [{ kid: 'srv-n13', jwk: serverJwk }]
      },
      'srv-n13'
    );
  }

  async function createTempHost(stateDir?: string) {
    const dir = stateDir || mkdtempSync(join(tmpdir(), 'signage-n13-state-'));
    if (!stateDir) {
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    }
    const distDir = mkdtempSync(join(tmpdir(), 'signage-n13-dist-'));
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }));
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body>OK</body></html>');

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir: dir, webDistDir: distDir });
    const addr = await host.start();
    return { host, addr, stateDir: dir };
  }

  function parseRangeBounds(rangeHeader: string | undefined, total: number): [number, number] {
    if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return [0, total - 1];
    const [s, e] = rangeHeader.slice(6).split('-');
    const start = Number(s);
    const end = e ? Math.min(Number(e), total - 1) : total - 1;
    return [start, end];
  }

  it('T-24: putus di 60% + simulasi daya mati (restart host & SyncEngine) -> lanjut dari offset host tanpa mengunduh ulang 60% awal', async () => {
    expect(DOWNLOAD_CHUNK_SIZE_BYTES).toBe(8 * 1024 * 1024);

    // 20 MiB aset dengan chunkSize 4 MiB -> 5 potongan (putus setelah potongan ke-3 = 12 MiB = 60%)
    const chunkSize = 4 * 1024 * 1024;
    const totalSize = 5 * chunkSize;
    const fullBuffer = Buffer.alloc(totalSize);
    for (let i = 0; i < totalSize; i += 4096) {
      fullBuffer.writeUInt32BE(i, i);
    }
    const sha = createHash('sha256').update(fullBuffer).digest('hex');
    const manifest = makeSignedManifest('v-t24', {
      vid1: { url: '/api/v1/player/assets/vid1', size: totalSize, sha256: sha, mime: 'video/mp4' }
    });

    const { host: host1, addr: addr1, stateDir } = await createTempHost();
    const storage1 = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr1.port}`,
      hostToken: host1.hostToken
    });

    const requestedRangesRun1: string[] = [];
    let assetRequestsRun1 = 0;
    const netRun1 = {
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes('/manifest')) {
          return {
            status: 200,
            headers: { etag: 'W/"v-t24"' },
            json: async () => manifest,
            text: async () => JSON.stringify(manifest),
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const headers = (init?.headers || {}) as Record<string, string>;
        const range = headers['Range'] || headers['range'];
        requestedRangesRun1.push(range || 'NONE');
        assetRequestsRun1++;
        // Setelah 3 potongan (60% = 12 MiB), putuskan daya / jaringan permanen pada run1
        if (assetRequestsRun1 > 3) {
          throw new Error('Simulated power/network cut at 60%');
        }
        const [start, end] = parseRangeBounds(range, totalSize);
        const slice = fullBuffer.subarray(start, end + 1);
        const ab = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        return {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${totalSize}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const clock1 = new ClockManager();
    const signer1 = new SignerManager(mockKeyStore, clock1, 'dev-t24', 'tok-t24');
    signer1.setServerSigningKeys([{ kid: 'srv-n13', jwk: serverJwk }]);
    const telemetry = { recordEvent: async () => {} } as any;

    const sync1 = new SyncEngine(
      netRun1 as any,
      storage1,
      signer1,
      telemetry,
      'https://cms.local',
      {},
      clock1,
      { chunkSizeBytes: chunkSize, chunkMaxRetries: 1, chunkRetryBaseMs: 5 }
    );

    const ok1 = await sync1.syncManifest();
    expect(ok1).toBe(false);
    expect(sync1.getActiveManifest()).toBeNull();
    expect(await storage1.getPartialAssetOffset(sha)).toBe(3 * chunkSize); // tepat 60%!

    // Simulasi mati daya: matikan host1, hidupkan host2 baru pada stateDir yang sama
    await host1.stop();
    const { host: host2, addr: addr2 } = await createTempHost(stateDir);
    cleanups.push(() => host2.stop());
    const storage2 = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr2.port}`,
      hostToken: host2.hostToken
    });
    expect(await storage2.getPartialAssetOffset(sha)).toBe(3 * chunkSize);

    const requestedRangesRun2: string[] = [];
    const netRun2 = {
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes('/manifest')) {
          return {
            status: 200,
            headers: { etag: 'W/"v-t24"' },
            json: async () => manifest,
            text: async () => JSON.stringify(manifest),
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const headers = (init?.headers || {}) as Record<string, string>;
        const range = headers['Range'] || headers['range'];
        requestedRangesRun2.push(range || 'NONE');
        const [start, end] = parseRangeBounds(range, totalSize);
        const slice = fullBuffer.subarray(start, end + 1);
        const ab = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        return {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${totalSize}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const clock2 = new ClockManager();
    const signer2 = new SignerManager(mockKeyStore, clock2, 'dev-t24', 'tok-t24');
    signer2.setServerSigningKeys([{ kid: 'srv-n13', jwk: serverJwk }]);

    const sync2 = new SyncEngine(
      netRun2 as any,
      storage2,
      signer2,
      telemetry,
      'https://cms.local',
      {},
      clock2,
      { chunkSizeBytes: chunkSize, chunkMaxRetries: 2, chunkRetryBaseMs: 5 }
    );

    const ok2 = await sync2.syncManifest();
    expect(ok2).toBe(true);
    expect(sync2.getActiveManifest()?.version).toBe('v-t24');
    // WAJIB lanjut tepat dari byte ke-12 MiB (60%), hanya 2 potongan tersisa!
    expect(requestedRangesRun2).toEqual([
      `bytes=${3 * chunkSize}-${4 * chunkSize - 1}`,
      `bytes=${4 * chunkSize}-${5 * chunkSize - 1}`
    ]);
    expect(await storage2.hasAsset(sha)).toBe(true);
  }, 20_000);

  it('retry per potongan dengan backoff, menghormati policy.download_parallel, dan puncak heap < 100 MB saat mengunduh 93 MiB', async () => {
    const { host, addr } = await createTempHost();
    cleanups.push(() => host.stop());
    const storage = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      hostToken: host.hostToken
    });

    // 1. Uji 93 MiB streaming per 8 MiB chunk + retry sementara di chunk #4
    const TOTAL_93M = 93 * 1024 * 1024;
    const CHUNK_8M = DOWNLOAD_CHUNK_SIZE_BYTES;
    const makeChunk = (start: number, end: number): Buffer => {
      const len = end - start + 1;
      const buf = Buffer.alloc(len);
      buf.fill(((start / CHUNK_8M) * 17 + 3) & 0xff);
      buf.writeUInt32BE(start >>> 0, 0);
      return buf;
    };

    const hasher = createHash('sha256');
    for (let off = 0; off < TOTAL_93M; off += CHUNK_8M) {
      const end = Math.min(off + CHUNK_8M - 1, TOTAL_93M - 1);
      hasher.update(makeChunk(off, end));
    }
    const sha93 = hasher.digest('hex');

    const manifest93 = makeSignedManifest(
      'v-93m',
      { big: { url: '/api/v1/player/assets/big', size: TOTAL_93M, sha256: sha93, mime: 'video/mp4' } },
      2
    );

    let transientFails = 0;
    const heapBefore = process.memoryUsage().heapUsed;
    let peakHeapDelta = 0;

    const net93 = {
      fetch: async (url: string, init?: RequestInit) => {
        if (url.includes('/manifest')) {
          return {
            status: 200,
            headers: { etag: 'W/"v-93m"' },
            json: async () => manifest93,
            text: async () => JSON.stringify(manifest93),
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const headers = (init?.headers || {}) as Record<string, string>;
        const [start, end] = parseRangeBounds(headers['Range'] || headers['range'], TOTAL_93M);
        // Gagal 503 2x pada chunk ke-4 untuk uji retry per potongan
        if (start === 3 * CHUNK_8M && transientFails < 2) {
          transientFails++;
          return {
            status: 503,
            headers: {},
            json: async () => ({}),
            text: async () => 'temp error',
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const chunk = makeChunk(start, end);
        const ab = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
        const delta = process.memoryUsage().heapUsed - heapBefore;
        if (delta > peakHeapDelta) peakHeapDelta = delta;
        return {
          status: 206,
          headers: { 'content-range': `bytes ${start}-${end}/${TOTAL_93M}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const clock = new ClockManager();
    const signer = new SignerManager(mockKeyStore, clock, 'dev-93m', 'tok-93m');
    signer.setServerSigningKeys([{ kid: 'srv-n13', jwk: serverJwk }]);
    const sync93 = new SyncEngine(
      net93 as any,
      storage,
      signer,
      { recordEvent: async () => {} } as any,
      'https://cms.local',
      {},
      clock,
      { chunkMaxRetries: 3, chunkRetryBaseMs: 5 }
    );

    expect(await sync93.syncManifest()).toBe(true);
    expect(transientFails).toBe(2);
    expect(await storage.hasAsset(sha93)).toBe(true);
    expect(peakHeapDelta).toBeLessThan(100 * 1024 * 1024); // < 100 MB

    // 2. Uji paralelisme = policy.download_parallel (4 aset, limit = 2)
    const smallAssets: Manifest['assets'] = {};
    const smallData = new Map<string, Buffer>();
    for (let i = 0; i < 4; i++) {
      const b = Buffer.from(`parallel-asset-${i}-content`);
      const s = createHash('sha256').update(b).digest('hex');
      smallAssets[`p${i}`] = { url: `/api/v1/player/assets/p${i}`, size: b.length, sha256: s, mime: 'text/plain' };
      smallData.set(`/api/v1/player/assets/p${i}`, b);
    }
    const manifestPar = makeSignedManifest('v-par', smallAssets, 2);

    let inFlight = 0;
    let maxInFlight = 0;
    const netPar = {
      fetch: async (url: string) => {
        if (url.includes('/manifest')) {
          return {
            status: 200,
            headers: { etag: 'W/"v-par"' },
            json: async () => manifestPar,
            text: async () => JSON.stringify(manifestPar),
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        const path = new URL(url).pathname;
        const b = smallData.get(path)!;
        const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        return {
          status: 206,
          headers: { 'content-range': `bytes 0-${b.length - 1}/${b.length}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const syncPar = new SyncEngine(
      netPar as any,
      storage,
      signer,
      { recordEvent: async () => {} } as any,
      'https://cms.local',
      {},
      clock,
      { chunkRetryBaseMs: 5 }
    );
    expect(await syncPar.syncManifest()).toBe(true);
    expect(maxInFlight).toBe(2);
  }, 30_000);

  it('GC hanya menghapus aset tak tereferensi setelah aktivasi penuh + masa tenggang 24 jam', async () => {
    const { host, addr } = await createTempHost();
    cleanups.push(() => host.stop());
    const storage = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      hostToken: host.hostToken
    });

    const oldBuf = Buffer.from('old-video-v1');
    const oldSha = createHash('sha256').update(oldBuf).digest('hex');
    const newBuf = Buffer.from('new-video-v2');
    const newSha = createHash('sha256').update(newBuf).digest('hex');

    await storage.saveAsset(oldSha, oldBuf, 'video/mp4');
    expect(await storage.hasAsset(oldSha)).toBe(true);

    let fakeNowMs = 1_765_000_000_000;
    const clock = new ClockManager(() => fakeNowMs);
    const signer = new SignerManager(mockKeyStore, clock, 'dev-gc', 'tok-gc');
    signer.setServerSigningKeys([{ kid: 'srv-n13', jwk: serverJwk }]);

    const mV2 = makeSignedManifest('v-gc-2', {
      n2: { url: '/api/v1/player/assets/n2', size: newBuf.length, sha256: newSha, mime: 'video/mp4' }
    });
    const mV3 = makeSignedManifest('v-gc-3', {
      n2: { url: '/api/v1/player/assets/n2', size: newBuf.length, sha256: newSha, mime: 'video/mp4' }
    });

    let currentManifest = mV2;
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
        const ab = newBuf.buffer.slice(newBuf.byteOffset, newBuf.byteOffset + newBuf.byteLength);
        return {
          status: 206,
          headers: { 'content-range': `bytes 0-${newBuf.length - 1}/${newBuf.length}` },
          json: async () => ({}),
          text: async () => '',
          arrayBuffer: async () => ab
        };
      },
      createWebSocket: () => ({})
    };

    const sync = new SyncEngine(
      net as any,
      storage,
      signer,
      { recordEvent: async () => {} } as any,
      'https://cms.local',
      {},
      clock
    );

    // T=0: aktivasi v2 -> aset lama TIDAK langsung dihapus (masa tenggang 24 jam)
    expect(await sync.syncManifest()).toBe(true);
    expect(await storage.hasAsset(newSha)).toBe(true);
    expect(await storage.hasAsset(oldSha)).toBe(true);

    // T+23 jam: masih belum dihapus
    fakeNowMs += 23 * 60 * 60 * 1000;
    currentManifest = mV3;
    expect(await sync.syncManifest()).toBe(true);
    expect(await storage.hasAsset(oldSha)).toBe(true);

    // T+24 jam + 1 menit: sekarang GC menghapus oldSha
    fakeNowMs += 61 * 60 * 1000;
    expect(await sync.syncManifest()).toBe(true);
    expect(await storage.hasAsset(oldSha)).toBe(false);
    expect(await storage.hasAsset(newSha)).toBe(true);
  });
});
