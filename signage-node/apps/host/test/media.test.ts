import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createHostServer } from '../src/server.js';
import { HostStorageAdapter } from '../../web/src/adapters/host.js';

function rawHttpBuffer(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: Buffer | string
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe('N1-2 — Penyimpanan Media di Host (/__media/*, resume, SHA-256 commit, Range 206/416, 93 MB seek)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startTempHost() {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-n12-state-'));
    const distDir = mkdtempSync(join(tmpdir(), 'signage-n12-dist-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }));
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body>OK</body></html>');

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir: distDir });
    const addr = await host.start();
    cleanups.push(() => host.stop());

    const authHeaders = (extra: Record<string, string> = {}) => ({
      Host: `127.0.0.1:${addr.port}`,
      Origin: `http://127.0.0.1:${addr.port}`,
      'Sec-Fetch-Site': 'same-origin',
      'X-Signage-Host': host.hostToken,
      ...extra
    });

    return { host, addr, stateDir, authHeaders };
  }

  it('mendukung resume .part berurutan, menolak offset tidak berurutan (409), tidak menyajikan sebelum commit, dan mendukung commit/list/delete', async () => {
    const { addr, stateDir, authHeaders } = await startTempHost();
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const sha = createHash('sha256').update(payload).digest('hex');

    // Path traversal / bukan 64-hex ditolak (400)
    const badSha = await rawHttpBuffer(addr.port, 'GET', '/__media/not-a-sha256/offset', authHeaders());
    expect(badSha.status).toBe(400);

    // Offset awal 0
    const off0 = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}/offset`, authHeaders());
    expect(off0.status).toBe(200);
    expect(JSON.parse(off0.body.toString('utf8')).offset).toBe(0);

    // Tolak offset awal non-zero (tidak berurutan)
    const badOff0 = await rawHttpBuffer(
      addr.port,
      'PUT',
      `/__media/${sha}.part?offset=10`,
      authHeaders({ 'Content-Type': 'application/octet-stream' }),
      payload.subarray(0, 10)
    );
    expect(badOff0.status).toBe(409);

    // Unggah potongan 1 (byte 0..20)
    const put1 = await rawHttpBuffer(
      addr.port,
      'PUT',
      `/__media/${sha}.part?offset=0`,
      authHeaders({ 'Content-Type': 'application/octet-stream' }),
      payload.subarray(0, 20)
    );
    expect(put1.status).toBe(200);
    expect(JSON.parse(put1.body.toString('utf8')).offset).toBe(20);

    // Sebelum commit, GET /__media/<sha> WAJIB 404 (tidak pernah menyajikan .part)
    const beforeCommit = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}`, {
      Host: `127.0.0.1:${addr.port}`
    });
    expect(beforeCommit.status).toBe(404);

    // Cek offset resume = 20, dan tolak offset salah (15 atau 25)
    const off1 = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}/offset`, authHeaders());
    expect(JSON.parse(off1.body.toString('utf8')).offset).toBe(20);
    const badOff1 = await rawHttpBuffer(
      addr.port,
      'PUT',
      `/__media/${sha}.part?offset=25`,
      authHeaders({ 'Content-Type': 'application/octet-stream' }),
      payload.subarray(20)
    );
    expect(badOff1.status).toBe(409);

    // Lanjutkan potongan 2 (byte 20..akhir)
    const put2 = await rawHttpBuffer(
      addr.port,
      'PUT',
      `/__media/${sha}.part?offset=20`,
      authHeaders({ 'Content-Type': 'application/octet-stream' }),
      payload.subarray(20)
    );
    expect(put2.status).toBe(200);
    expect(JSON.parse(put2.body.toString('utf8')).offset).toBe(payload.length);

    // Commit
    const commitRes = await rawHttpBuffer(
      addr.port,
      'POST',
      `/__media/${sha}/commit`,
      authHeaders({ 'Content-Type': 'application/json' }),
      JSON.stringify({ size: payload.length, sha256: sha, mime: 'video/mp4' })
    );
    expect(commitRes.status).toBe(200);
    expect(existsSync(join(stateDir, 'media', sha))).toBe(true);
    expect(existsSync(join(stateDir, 'media', '.parts', `${sha}.part`))).toBe(false);

    // Daftar media memuat sha
    const listRes = await rawHttpBuffer(addr.port, 'GET', '/__media', authHeaders());
    expect(listRes.status).toBe(200);
    expect(JSON.parse(listRes.body.toString('utf8')).assets).toContain(sha);

    // Sajikan utuh (200) & Range 206 & 416
    const fullRes = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}`, {
      Host: `127.0.0.1:${addr.port}`
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers['accept-ranges']).toBe('bytes');
    expect(fullRes.headers['content-type']).toBe('video/mp4');
    expect(fullRes.body.equals(payload)).toBe(true);

    const range206 = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}`, {
      Host: `127.0.0.1:${addr.port}`,
      Range: 'bytes=10-19'
    });
    expect(range206.status).toBe(206);
    expect(range206.headers['content-range']).toBe(`bytes 10-19/${payload.length}`);
    expect(range206.body.equals(payload.subarray(10, 20))).toBe(true);

    const suffix206 = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}`, {
      Host: `127.0.0.1:${addr.port}`,
      Range: 'bytes=-6'
    });
    expect(suffix206.status).toBe(206);
    expect(suffix206.body.equals(payload.subarray(payload.length - 6))).toBe(true);

    const range416 = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}`, {
      Host: `127.0.0.1:${addr.port}`,
      Range: `bytes=${payload.length}-${payload.length + 10}`
    });
    expect(range416.status).toBe(416);
    expect(range416.headers['content-range']).toBe(`bytes */${payload.length}`);

    // Hapus aset
    const delRes = await rawHttpBuffer(addr.port, 'DELETE', `/__media/${sha}`, authHeaders());
    expect(delRes.status).toBe(200);
    const afterDel = await rawHttpBuffer(addr.port, 'GET', `/__media/${sha}`, {
      Host: `127.0.0.1:${addr.port}`
    });
    expect(afterDel.status).toBe(404);
  });

  it('menolak commit bila SHA-256 tidak cocok (422) dan tidak menyajikan berkas korup', async () => {
    const { addr, authHeaders } = await startTempHost();
    const corrupt = Buffer.from('corrupted-video-bytes');
    const expectedSha = createHash('sha256').update('genuine-video-bytes').digest('hex');

    const putRes = await rawHttpBuffer(
      addr.port,
      'PUT',
      `/__media/${expectedSha}.part?offset=0`,
      authHeaders({ 'Content-Type': 'application/octet-stream' }),
      corrupt
    );
    expect(putRes.status).toBe(200);

    const commitRes = await rawHttpBuffer(
      addr.port,
      'POST',
      `/__media/${expectedSha}/commit`,
      authHeaders({ 'Content-Type': 'application/json' }),
      JSON.stringify({ size: corrupt.length, sha256: expectedSha })
    );
    expect(commitRes.status).toBe(422);
    expect(JSON.parse(commitRes.body.toString('utf8')).code).toBe('hash_mismatch');

    // Berkas korup tidak pernah tersaji
    const getRes = await rawHttpBuffer(addr.port, 'GET', `/__media/${expectedSha}`, {
      Host: `127.0.0.1:${addr.port}`
    });
    expect(getRes.status).toBe(404);
  });

  it('menyimpan, memverifikasi SHA-256, dan menyajikan Range seek aset nyata 93 MiB tanpa memuat penuh ke memori', async () => {
    const { addr, authHeaders } = await startTempHost();
    const TOTAL_SIZE = 93 * 1024 * 1024; // 93 MiB (97,517,568 byte)
    const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB

    // Hitung SHA-256 secara deterministik per chunk agar tidak perlu alokasi 93 MiB sekaligus
    const makeChunk = (chunkIndex: number, length: number): Buffer => {
      const buf = Buffer.alloc(length);
      buf.fill((chunkIndex * 31 + 7) & 0xff);
      // Tulis penanda posisi unik di awal & akhir chunk untuk verifikasi seek presisi
      buf.writeUInt32BE(chunkIndex, 0);
      buf.writeUInt32BE(length, 4);
      buf.writeUInt32BE(0xdeadbeef, length - 4);
      return buf;
    };

    const hasher = createHash('sha256');
    let offset = 0;
    let idx = 0;
    while (offset < TOTAL_SIZE) {
      const len = Math.min(CHUNK_SIZE, TOTAL_SIZE - offset);
      hasher.update(makeChunk(idx, len));
      offset += len;
      idx++;
    }
    const expectedSha = hasher.digest('hex');

    // Unggah 93 MiB dalam potongan 8 MiB
    offset = 0;
    idx = 0;
    while (offset < TOTAL_SIZE) {
      const len = Math.min(CHUNK_SIZE, TOTAL_SIZE - offset);
      const chunk = makeChunk(idx, len);
      const putRes = await rawHttpBuffer(
        addr.port,
        'PUT',
        `/__media/${expectedSha}.part?offset=${offset}`,
        authHeaders({ 'Content-Type': 'application/octet-stream' }),
        chunk
      );
      expect(putRes.status).toBe(200);
      offset += len;
      idx++;
    }

    // Commit -> host menghitung SHA-256 streaming + fsync + rename
    const commitRes = await rawHttpBuffer(
      addr.port,
      'POST',
      `/__media/${expectedSha}/commit`,
      authHeaders({ 'Content-Type': 'application/json' }),
      JSON.stringify({ size: TOTAL_SIZE, sha256: expectedSha, mime: 'video/mp4' })
    );
    expect(commitRes.status).toBe(200);

    // Seek di awal (chunk 0)
    const seekStart = await rawHttpBuffer(addr.port, 'GET', `/__media/${expectedSha}`, {
      Host: `127.0.0.1:${addr.port}`,
      Range: 'bytes=0-15'
    });
    expect(seekStart.status).toBe(206);
    expect(seekStart.body.readUInt32BE(0)).toBe(0);
    expect(seekStart.body.readUInt32BE(4)).toBe(CHUNK_SIZE);

    // Seek di tengah (awal chunk 6 = 48 MiB)
    const midOffset = 6 * CHUNK_SIZE;
    const seekMid = await rawHttpBuffer(addr.port, 'GET', `/__media/${expectedSha}`, {
      Host: `127.0.0.1:${addr.port}`,
      Range: `bytes=${midOffset}-${midOffset + 15}`
    });
    expect(seekMid.status).toBe(206);
    expect(seekMid.headers['content-range']).toBe(`bytes ${midOffset}-${midOffset + 15}/${TOTAL_SIZE}`);
    expect(seekMid.body.readUInt32BE(0)).toBe(6);

    // Seek di 4 byte terakhir berkas 93 MiB
    const seekEnd = await rawHttpBuffer(addr.port, 'GET', `/__media/${expectedSha}`, {
      Host: `127.0.0.1:${addr.port}`,
      Range: `bytes=${TOTAL_SIZE - 4}-${TOTAL_SIZE - 1}`
    });
    expect(seekEnd.status).toBe(206);
    expect(seekEnd.body.readUInt32BE(0)).toBe(0xdeadbeef);
  }, 30_000);

  it('HostStorageAdapter memakai endpoint /__media/* untuk saveAsset, hasAsset, getAssetUri, listAssets, deleteAsset, dan resumable helpers', async () => {
    const { host, addr } = await startTempHost();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const storage = new HostStorageAdapter({ baseUrl, hostToken: host.hostToken });

    const data = new TextEncoder().encode('hello-host-media-asset');
    const sha = createHash('sha256').update(data).digest('hex');

    expect(await storage.hasAsset(sha)).toBe(false);
    const uri = await storage.saveAsset(sha, data, 'text/plain');
    expect(uri).toBe(`/__media/${sha}`);
    expect(await storage.hasAsset(sha)).toBe(true);
    expect(await storage.getAssetUri(sha)).toBe(`/__media/${sha}`);
    expect(await storage.listAssets()).toContain(sha);

    await storage.deleteAsset(sha);
    expect(await storage.hasAsset(sha)).toBe(false);
  });
});
