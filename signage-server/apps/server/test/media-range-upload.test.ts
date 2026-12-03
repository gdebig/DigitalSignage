import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { formatRestStringToSign, signP1363 } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config/index.js';
import type { Database } from '../src/db/database.js';
import type { MediaService } from '../src/media/service.js';
import { hashDeviceToken } from '../src/security/secrets.js';

function makeValidMp4Header(): Buffer {
  // 16-byte valid ISO BMFF MP4 ftyp box (isom)
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00
  ]);
}

function make1000ByteMp4Fixture(): Buffer {
  const buf = Buffer.alloc(1000);
  const header = makeValidMp4Header();
  header.copy(buf, 0);
  for (let i = header.length; i < buf.length; i++) {
    buf[i] = i % 251;
  }
  return buf;
}

function makeSignedDeviceHeaders(params: {
  method: string;
  path: string;
  deviceId: string;
  token: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
  range?: string;
}) {
  const tsSec = Math.floor(Date.now() / 1000);
  const nonce = randomUUID();
  const stringToSign = formatRestStringToSign(params.method, params.path, tsSec, nonce, '');
  const sig = signP1363(params.privateKey, stringToSign);
  const headers: Record<string, string> = {
    authorization: `Device ${params.token}`,
    'x-device-id': params.deviceId,
    'x-ts': String(tsSec),
    'x-nonce': nonce,
    'x-sig': sig
  };
  if (params.range !== undefined) {
    headers['range'] = params.range;
  }
  return headers;
}

describe('S0-6 — RFC 9110 Range Semantics & Atomic Streaming Uploads', () => {
  let tmpDir: string;
  let app: FastifyInstance;
  let db: Database;
  let mediaService: MediaService;

  const deviceKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const devicePubJwk = deviceKeys.publicKey.export({ format: 'jwk' }) as Record<string, any>;
  const deviceId = 'dev-s06-01';
  const deviceToken = 'tok-s06-secret-token';
  const assetData = make1000ByteMp4Fixture();
  let assetId: string;
  let assetSha256: string;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'signage-s0-6-'));
    const config: Config = {
      PORT: 0,
      HOST: '127.0.0.1',
      NODE_ENV: 'test',
      STORAGE_DIR: tmpDir,
      COOKIE_SECRET: 'test-cookie-secret-s0-6-very-long-32-chars',
      ADMIN_INITIAL_USERNAME: 'admin',
      ADMIN_INITIAL_PASSWORD: 'TestAdminPassword123!',
      ROOT_CA_FINGERPRINT: '0'.repeat(64),
      TRUST_PROXY: 'false',
      CORS_ALLOWED_ORIGINS: '',
      CLAMAV_REQUIRED: false
    };
    app = buildApp(config);
    await app.ready();
    db = (app as any).db;
    mediaService = (app as any).mediaService;

    db.saveDevice({
      id: deviceId,
      public_key: devicePubJwk,
      token_hash: hashDeviceToken(deviceToken),
      platform: 'linux',
      mode: 'browser',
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
      },
      created_at: Date.now()
    });

    const item = await mediaService.saveUploadedStream(
      'sample-1000b.mp4',
      Readable.from([assetData]),
      'usr-admin-01'
    );
    assetId = item.id;
    assetSha256 = item.sha256;
  });

  afterEach(async () => {
    await app.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('Range table on 1000-byte asset (15 cases)', () => {
    const cases: Array<{
      name: string;
      range?: string;
      expectedStatus: 200 | 206 | 416;
      expectedStart?: number;
      expectedEnd?: number;
      expectedContentRange?: string;
    }> = [
      { name: 'no Range header -> 200 full 1000 B', range: undefined, expectedStatus: 200, expectedStart: 0, expectedEnd: 999 },
      { name: 'bytes=0- -> 206 full 0-999/1000', range: 'bytes=0-', expectedStatus: 206, expectedStart: 0, expectedEnd: 999, expectedContentRange: 'bytes 0-999/1000' },
      { name: 'bytes=0-0 -> 206 first single byte', range: 'bytes=0-0', expectedStatus: 206, expectedStart: 0, expectedEnd: 0, expectedContentRange: 'bytes 0-0/1000' },
      { name: 'bytes=0-99 -> 206 first 100 bytes', range: 'bytes=0-99', expectedStatus: 206, expectedStart: 0, expectedEnd: 99, expectedContentRange: 'bytes 0-99/1000' },
      { name: 'bytes=500- -> 206 open-ended tail', range: 'bytes=500-', expectedStatus: 206, expectedStart: 500, expectedEnd: 999, expectedContentRange: 'bytes 500-999/1000' },
      { name: 'bytes=999- -> 206 last single byte', range: 'bytes=999-', expectedStatus: 206, expectedStart: 999, expectedEnd: 999, expectedContentRange: 'bytes 999-999/1000' },
      { name: 'bytes=-500 -> 206 suffix 500 bytes', range: 'bytes=-500', expectedStatus: 206, expectedStart: 500, expectedEnd: 999, expectedContentRange: 'bytes 500-999/1000' },
      { name: 'bytes=-1 -> 206 suffix last 1 byte', range: 'bytes=-1', expectedStatus: 206, expectedStart: 999, expectedEnd: 999, expectedContentRange: 'bytes 999-999/1000' },
      { name: 'bytes=-5000 -> 206 suffix exceeding size clamped to 0-999', range: 'bytes=-5000', expectedStatus: 206, expectedStart: 0, expectedEnd: 999, expectedContentRange: 'bytes 0-999/1000' },
      { name: 'bytes=900-9999 -> 206 end clamped to size-1 (999)', range: 'bytes=900-9999', expectedStatus: 206, expectedStart: 900, expectedEnd: 999, expectedContentRange: 'bytes 900-999/1000' },
      { name: 'bytes=1000- -> 416 start >= size', range: 'bytes=1000-', expectedStatus: 416, expectedContentRange: 'bytes */1000' },
      { name: 'bytes=1000-1050 -> 416 start >= size with end', range: 'bytes=1000-1050', expectedStatus: 416, expectedContentRange: 'bytes */1000' },
      { name: 'bytes=500-200 -> 416 start > end', range: 'bytes=500-200', expectedStatus: 416, expectedContentRange: 'bytes */1000' },
      { name: 'bytes=-0 -> 416 zero suffix unsatisfiable', range: 'bytes=-0', expectedStatus: 416, expectedContentRange: 'bytes */1000' },
      { name: 'items=0-10 -> 200 non-bytes unit ignored', range: 'items=0-10', expectedStatus: 200, expectedStart: 0, expectedEnd: 999 }
    ];

    for (const tc of cases) {
      it(tc.name, async () => {
        const path = `/api/v1/player/assets/${assetId}`;
        const res = await app.inject({
          method: 'GET',
          url: path,
          headers: makeSignedDeviceHeaders({
            method: 'GET',
            path,
            deviceId,
            token: deviceToken,
            privateKey: deviceKeys.privateKey,
            range: tc.range
          })
        });

        expect(res.statusCode).toBe(tc.expectedStatus);
        expect(res.headers['etag']).toBe(`"${assetSha256}"`);
        expect(res.headers['accept-ranges']).toBe('bytes');

        if (tc.expectedStatus === 416) {
          expect(res.headers['content-range']).toBe(tc.expectedContentRange);
          expect(Number(res.headers['content-length'])).toBe(0);
          expect(res.rawPayload.length).toBe(0);
        } else {
          const expectedSlice = assetData.subarray(tc.expectedStart!, tc.expectedEnd! + 1);
          expect(Number(res.headers['content-length'])).toBe(expectedSlice.length);
          expect(res.rawPayload.length).toBe(expectedSlice.length);
          expect(Buffer.compare(res.rawPayload, expectedSlice)).toBe(0);
          if (tc.expectedStatus === 206) {
            expect(res.headers['content-range']).toBe(tc.expectedContentRange);
          }
        }
      });
    }
  });

  describe('Atomic streaming upload resilience & bounded memory', () => {
    it('streams a 100 MB video upload with < 50 MB RSS growth, exact SHA-256, and atomic rename', async () => {
      const targetSize = 100 * 1024 * 1024; // 100 MiB
      const chunkSize = 256 * 1024; // 256 KiB reusable chunk
      const mp4Header = makeValidMp4Header();
      const firstChunk = Buffer.alloc(chunkSize, 0x41);
      mp4Header.copy(firstChunk, 0);
      const bodyChunk = Buffer.alloc(chunkSize, 0x42);

      const expectedHash = createHash('sha256');
      let remaining = targetSize;
      let isFirst = true;

      const stream = new Readable({
        read() {
          if (remaining <= 0) {
            this.push(null);
            return;
          }
          const src = isFirst ? firstChunk : bodyChunk;
          isFirst = false;
          const slice = remaining >= chunkSize ? src : src.subarray(0, remaining);
          remaining -= slice.length;
          expectedHash.update(slice);
          this.push(slice);
        }
      });

      const rssBefore = process.memoryUsage().rss;
      const uploaded = await mediaService.saveUploadedStream('big-promo.mp4', stream, 'usr-admin-01');
      const rssAfter = process.memoryUsage().rss;
      const rssDeltaMb = (rssAfter - rssBefore) / (1024 * 1024);

      const expectedSha = expectedHash.digest('hex');
      expect(uploaded.size).toBe(targetSize);
      expect(uploaded.sha256).toBe(expectedSha);
      expect(existsSync(join(tmpDir, 'media', `${expectedSha}.mp4`))).toBe(true);
      expect(readdirSync(join(tmpDir, 'media', '.parts'))).toHaveLength(0);
      expect(rssDeltaMb).toBeLessThan(50);
    }, 30_000);

    it('leaves zero hash-named files and zero .part files when upload aborts mid-stream', async () => {
      const mediaDir = join(tmpDir, 'media');
      const partsDir = join(mediaDir, '.parts');
      const beforeFiles = new Set(readdirSync(mediaDir));
      const beforeMediaCount = db.listMedia().length;

      const mp4Header = makeValidMp4Header();
      const firstChunk = Buffer.alloc(64 * 1024, 0x55);
      mp4Header.copy(firstChunk, 0);

      let chunksSent = 0;
      const abortingStream = new Readable({
        read() {
          if (chunksSent < 10) {
            chunksSent += 1;
            this.push(firstChunk);
          } else {
            this.destroy(new Error('Simulated client disconnect mid-upload'));
          }
        }
      });

      await expect(
        mediaService.saveUploadedStream('interrupted.mp4', abortingStream, 'usr-admin-01')
      ).rejects.toThrow(/Simulated client disconnect/i);

      const afterFiles = readdirSync(mediaDir);
      const newFiles = afterFiles.filter((f) => !beforeFiles.has(f));
      expect(newFiles).toHaveLength(0);
      expect(readdirSync(partsDir)).toHaveLength(0);
      expect(db.listMedia().length).toBe(beforeMediaCount);
    });

    it('never uses writeFileSync directly in media/service.ts', () => {
      const src = readFileSync(
        fileURLToPath(new URL('../src/media/service.ts', import.meta.url)),
        'utf8'
      );
      expect(src).not.toMatch(/\bwriteFileSync\b/);
    });
  });
});
