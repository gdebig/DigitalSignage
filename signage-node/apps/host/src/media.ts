import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { applyBaseSecurityHeaders } from './security.js';
import { ensureSecureDir, writeAtomicSecureFile } from './storage.js';

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function isValidSha256(value: string): boolean {
  return SHA256_HEX_RE.test(value);
}

export type ParsedRange =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * RFC 9110 single byte-range parser (selaras dengan kontrak §8).
 */
export function parseByteRange(rangeHeader: string | undefined, totalSize: number): ParsedRange {
  if (!rangeHeader || !rangeHeader.trim()) {
    return { kind: 'full' };
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { kind: 'unsatisfiable' };
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) {
    return { kind: 'unsatisfiable' };
  }
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return { kind: 'unsatisfiable' };
  }
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (totalSize <= 0) {
    return { kind: 'unsatisfiable' };
  }

  // Suffix range: bytes=-N
  if (startStr === '') {
    if (!/^\d+$/.test(endStr)) return { kind: 'unsatisfiable' };
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const start = Math.max(0, totalSize - suffixLen);
    return { kind: 'partial', start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startStr)) return { kind: 'unsatisfiable' };
  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }

  if (endStr === '') {
    return { kind: 'partial', start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endStr)) return { kind: 'unsatisfiable' };
  const rawEnd = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return { kind: 'unsatisfiable' };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { kind: 'partial', start, end };
}

function fsyncPath(filePath: string): void {
  try {
    const fd = openSync(filePath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // abaikan pada FS yang tidak mendukung fsync
  }
}

function computeFileSha256Streaming(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export class MediaStoreError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

export class HostMediaStore {
  public readonly mediaDir: string;
  public readonly partsDir: string;

  constructor(stateDir: string) {
    ensureSecureDir(stateDir);
    this.mediaDir = join(stateDir, 'media');
    this.partsDir = join(this.mediaDir, '.parts');
    ensureSecureDir(this.mediaDir);
    ensureSecureDir(this.partsDir);
  }

  private assertValidSha(sha: string): string {
    if (!isValidSha256(sha)) {
      throw new MediaStoreError(400, 'invalid_sha256', `Identifier SHA-256 tidak valid: "${sha}"`);
    }
    return sha;
  }

  private getFinalPath(sha: string): string {
    return join(this.mediaDir, this.assertValidSha(sha));
  }

  private getMetaPath(sha: string): string {
    return join(this.mediaDir, `${this.assertValidSha(sha)}.meta.json`);
  }

  private getPartPath(sha: string): string {
    return join(this.partsDir, `${this.assertValidSha(sha)}.part`);
  }

  public getPartOffset(sha: string): number {
    const partPath = this.getPartPath(sha);
    if (!existsSync(partPath)) return 0;
    return statSync(partPath).size;
  }

  public hasCommitted(sha: string): boolean {
    if (!isValidSha256(sha)) return false;
    return existsSync(this.getFinalPath(sha));
  }

  public listCommitted(): string[] {
    if (!existsSync(this.mediaDir)) return [];
    return readdirSync(this.mediaDir)
      .filter((entry) => isValidSha256(entry))
      .sort();
  }

  public deleteAsset(sha: string): void {
    const valid = this.assertValidSha(sha);
    for (const p of [this.getFinalPath(valid), this.getMetaPath(valid), this.getPartPath(valid)]) {
      if (existsSync(p)) {
        rmSync(p, { force: true });
      }
    }
    fsyncPath(this.mediaDir);
  }

  /**
   * Menulis potongan stream secara berurutan ke `media/.parts/<sha>.part`.
   * Menolak offset yang tidak cocok dengan ukuran `.part` saat ini (HTTP 409).
   */
  public async appendPartStream(
    sha: string,
    offset: number,
    req: IncomingMessage
  ): Promise<{ offset: number; bytesWritten: number }> {
    const valid = this.assertValidSha(sha);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new MediaStoreError(400, 'invalid_offset', 'Parameter offset harus bilangan bulat >= 0');
    }

    ensureSecureDir(this.partsDir);
    const partPath = this.getPartPath(valid);
    const currentSize = existsSync(partPath) ? statSync(partPath).size : 0;

    if (offset !== currentSize) {
      // Kuras stream request sebelum menolak agar koneksi HTTP tidak macet
      req.resume();
      throw new MediaStoreError(
        409,
        'offset_mismatch',
        `Offset tidak berurutan: diharapkan ${currentSize}, diterima ${offset}`,
        { expected_offset: currentSize }
      );
    }

    let bytesWritten = 0;
    await new Promise<void>((resolveWrite, rejectWrite) => {
      const ws = createWriteStream(partPath, {
        flags: currentSize === 0 ? 'w' : 'a',
        mode: 0o600
      });

      const onError = (err: Error) => {
        ws.destroy();
        rejectWrite(err);
      };

      req.on('error', onError);
      ws.on('error', onError);
      req.on('data', (chunk: Buffer | string) => {
        bytesWritten += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      });
      ws.on('finish', () => resolveWrite());

      req.pipe(ws);
    });

    try {
      chmodSync(partPath, 0o600);
    } catch {
      // ignore
    }
    fsyncPath(partPath);

    return {
      offset: currentSize + bytesWritten,
      bytesWritten
    };
  }

  /**
   * Verifikasi ukuran + SHA-256 secara streaming, fsync, rename atomik ke `media/<sha>`, dan fsync direktori.
   */
  public async commitPart(
    sha: string,
    expectedSize: number,
    expectedSha256: string,
    mime?: string
  ): Promise<{ sha256: string; size: number; uri: string }> {
    const valid = this.assertValidSha(sha);
    if (!isValidSha256(String(expectedSha256 || '').toLowerCase()) || String(expectedSha256).toLowerCase() !== valid) {
      throw new MediaStoreError(400, 'sha256_mismatch_param', 'Parameter sha256 tidak cocok dengan URL');
    }
    if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
      throw new MediaStoreError(400, 'invalid_size', 'Parameter size tidak valid');
    }

    const partPath = this.getPartPath(valid);
    if (!existsSync(partPath)) {
      // Idempoten bila aset sudah pernah ter-commit dengan ukuran cocok
      const finalPath = this.getFinalPath(valid);
      if (existsSync(finalPath) && statSync(finalPath).size === expectedSize) {
        return { sha256: valid, size: expectedSize, uri: `/__media/${valid}` };
      }
      throw new MediaStoreError(404, 'part_not_found', 'Berkas .part belum ada');
    }

    const actualSize = statSync(partPath).size;
    if (actualSize !== expectedSize) {
      throw new MediaStoreError(
        400,
        'size_mismatch',
        `Ukuran berkas tidak cocok: diharapkan ${expectedSize}, aktual ${actualSize}`,
        { expected_size: expectedSize, actual_size: actualSize }
      );
    }

    const actualSha = await computeFileSha256Streaming(partPath);
    if (actualSha !== valid) {
      rmSync(partPath, { force: true });
      throw new MediaStoreError(
        422,
        'hash_mismatch',
        `Verifikasi SHA-256 gagal saat commit (diharapkan ${valid}, aktual ${actualSha})`,
        { expected: valid, actual: actualSha }
      );
    }

    fsyncPath(partPath);
    try {
      chmodSync(partPath, 0o600);
    } catch {
      // ignore
    }

    const finalPath = this.getFinalPath(valid);
    renameSync(partPath, finalPath);

    if (mime && typeof mime === 'string') {
      writeAtomicSecureFile(
        this.getMetaPath(valid),
        JSON.stringify({ mime: mime.trim(), size: expectedSize, committed_at: Date.now() }),
        { backup: false }
      );
    }

    fsyncPath(this.mediaDir);

    return {
      sha256: valid,
      size: expectedSize,
      uri: `/__media/${valid}`
    };
  }

  private readMimeType(sha: string): string {
    const metaPath = this.getMetaPath(sha);
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        if (typeof meta?.mime === 'string' && meta.mime.trim()) {
          return meta.mime.trim();
        }
      } catch {
        // fallback ke default
      }
    }
    return 'application/octet-stream';
  }

  /**
   * Menyajikan berkas media committed (`media/<sha>`) dengan dukungan HTTP Range (200 / 206 / 416).
   * Tidak pernah menyajikan berkas `.part`.
   */
  public serveCommitted(
    sha: string,
    rangeHeader: string | undefined,
    method: 'GET' | 'HEAD',
    res: ServerResponse
  ): void {
    const valid = this.assertValidSha(sha);
    const finalPath = this.getFinalPath(valid);
    if (!existsSync(finalPath)) {
      applyBaseSecurityHeaders(res);
      const body = JSON.stringify({ error: 'Media tidak ditemukan', code: 'media_not_found' });
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body)
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    const totalSize = statSync(finalPath).size;
    const mime = this.readMimeType(valid);
    const parsed = parseByteRange(rangeHeader, totalSize);

    applyBaseSecurityHeaders(res);

    if (parsed.kind === 'unsatisfiable') {
      res.writeHead(416, {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': 0,
        ETag: `"${valid}"`
      });
      res.end();
      return;
    }

    if (parsed.kind === 'partial') {
      const length = parsed.end - parsed.start + 1;
      res.writeHead(206, {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
        'Content-Length': length,
        ETag: `"${valid}"`,
        'Cache-Control': 'private, max-age=31536000, immutable'
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(finalPath, { start: parsed.start, end: parsed.end });
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Length': totalSize,
      ETag: `"${valid}"`,
      'Cache-Control': 'private, max-age=31536000, immutable'
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(finalPath);
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  }
}
