import {
  existsSync,
  readdirSync,
  statSync,
  createReadStream,
  renameSync,
  unlinkSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync
} from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { hashSha256Hex } from '@signage/protocol';
import type { Repository } from '../db/repository.js';
import type { MediaItem } from '../db/types.js';
import { safeJoin, safeJoinExistingFile, assertPathInsideDir } from '../security/safe-join.js';
import { ensureSecureDir } from '../security/secrets.js';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_VIDEO_BYTES,
  EICAR_SIGNATURE,
  UploadValidationError,
  detectMediaFromMagicBytes,
  extensionFromMimeAllowlist,
  sanitizeOriginalName,
  scanFileWithClamAv,
  type DetectedMediaType
} from '../security/upload.js';

export interface UploadSizeLimits {
  maxImageBytes?: number;
  maxVideoBytes?: number;
}

export type ParsedByteRange =
  | { kind: 'valid'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'ignore' };

/**
 * S0-6 / Kontrak §8 / RFC 9110 §14.1.2:
 * Parser Range untuk `bytes=a-b`, `bytes=a-`, dan `bytes=-n`.
 * - Klem `b` yang melebihi ukuran berkas ke `fileSize - 1`.
 * - Klem suffix `n > fileSize` ke `0..fileSize - 1`.
 * - Mengembalikan `unsatisfiable` (416) hanya bila `a >= fileSize`, `a > b`, `bytes=-0`, atau berkas 0 byte.
 * - Mengembalikan `ignore` (200 penuh) bila unit bukan `bytes`, sintaks rusak, atau multi-range.
 */
export function parseByteRange(rangeHeader: string, fileSize: number): ParsedByteRange {
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(.+)$/i.exec(trimmed);
  if (!match) {
    return { kind: 'ignore' };
  }

  const rangeSpec = match[1].trim();
  if (rangeSpec.includes(',')) {
    return { kind: 'ignore' };
  }

  const specMatch = /^(\d*)-(\d*)$/.exec(rangeSpec);
  if (!specMatch) {
    return { kind: 'ignore' };
  }

  const [, rawStart, rawEnd] = specMatch;
  if (!rawStart && !rawEnd) {
    return { kind: 'ignore' };
  }

  if (fileSize <= 0) {
    return { kind: 'unsatisfiable' };
  }

  // Suffix range: bytes=-n
  if (!rawStart && rawEnd) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const start = Math.max(0, fileSize - suffixLength);
    return { kind: 'valid', start, end: fileSize - 1 };
  }

  // Open-ended or explicit range: bytes=a- | bytes=a-b
  const start = Number.parseInt(rawStart, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return { kind: 'unsatisfiable' };
  }

  if (!rawEnd) {
    return { kind: 'valid', start, end: fileSize - 1 };
  }

  const parsedEnd = Number.parseInt(rawEnd, 10);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
    return { kind: 'unsatisfiable' };
  }

  const end = Math.min(parsedEnd, fileSize - 1);
  return { kind: 'valid', start, end };
}

export class MediaService {
  private mediaDir: string;
  private partsDir: string;

  constructor(
    private db: Repository,
    storageDir: string
  ) {
    this.mediaDir = safeJoin(storageDir, 'media');
    this.partsDir = safeJoin(this.mediaDir, '.parts');
    ensureSecureDir(this.mediaDir);
    ensureSecureDir(this.partsDir);
    if (!this.db.init) {
      void this.syncExistingFiles();
    }
  }

  async syncExistingFiles(): Promise<void> {
    if (!existsSync(this.mediaDir)) return;
    try {
      const files = readdirSync(this.mediaDir);
      for (const file of files) {
        if (file.startsWith('.')) continue;
        let fullPath: string | null;
        try {
          fullPath = safeJoinExistingFile(this.mediaDir, file);
        } catch {
          continue;
        }
        if (!fullPath) continue;
        const stat = statSync(fullPath);
        if (!stat.isFile() || stat.size === 0) continue;

        const sha256 = file.includes('.') ? file.split('.')[0] : file;
        const exists = await this.db.getMediaById(sha256);
        if (!exists) {
          const ext = file.includes('.') ? file.split('.').pop()?.toLowerCase() : 'bin';
          const isVideo = ext === 'mp4' || ext === 'webm' || ext === 'mov';
          const isImage = ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'webp';
          const mime = isVideo ? `video/${ext}` : isImage ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'application/octet-stream';
          const item: MediaItem = {
            id: `med-${sha256.slice(0, 8)}`,
            name: `Media (${file})`,
            type: isVideo ? 'video' : isImage ? 'image' : 'doc',
            mime,
            size: stat.size,
            sha256,
            path: fullPath,
            meta: { originalName: file },
            created_at: stat.birthtimeMs || Date.now()
          };
          await this.db.saveMedia(item);
        }
      }
    } catch (err) {
      console.warn('Failed to sync existing media files:', err);
    }
  }

  /**
   * SK0-3 / SV-10 / SV-11 / S0-6:
   * Unggahan streaming langsung ke berkas `.part`, deteksi tipe ketat dari magic-bytes,
   * ekstensi dari tipe terdeteksi (bukan nama klien), nama asli disanitasi (≤ 120 char),
   * pemeriksaan pola EICAR + ClamAV, batas ukuran per tipe, fsync + rename atomik.
   */
  async saveUploadedStream(
    rawFilename: string,
    fileStream: NodeJS.ReadableStream & { truncated?: boolean },
    uploadedBy?: string | null,
    limits: UploadSizeLimits = {}
  ): Promise<MediaItem> {
    const maxImageBytes = limits.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const maxVideoBytes = limits.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES;
    const safeName = sanitizeOriginalName(rawFilename);

    const partFilename = `${randomUUID()}.part`;
    const partPath = safeJoin(this.partsDir, partFilename);

    const hash = createHash('sha256');
    let totalBytes = 0;
    let detected: DetectedMediaType | null = null;
    let headerChunks: Buffer[] = [];
    let headerLen = 0;
    let eicarTail: Buffer = Buffer.alloc(0);

    const fh = await openAsync(partPath, 'w', 0o600);
    let closed = false;

    const cleanupPart = async () => {
      if (!closed) {
        closed = true;
        try {
          await fh.close();
        } catch {}
      }
      if (existsSync(partPath)) {
        try {
          unlinkSync(partPath);
        } catch {}
      }
    };

    try {
      for await (const rawChunk of fileStream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (chunk.length === 0) continue;

        // 1. Deteksi pola EICAR lintas batas chunk tanpa menyalin seluruh chunk (hemat RSS)
        if (chunk.includes(EICAR_SIGNATURE)) {
          throw new UploadValidationError(422, 'malware_detected', 'Berkas ditolak: terdeteksi pola malware (EICAR)');
        }
        if (eicarTail.length > 0) {
          const boundaryHead = chunk.subarray(0, Math.min(chunk.length, EICAR_SIGNATURE.length - 1));
          const boundaryWindow = Buffer.concat([eicarTail, boundaryHead]);
          if (boundaryWindow.includes(EICAR_SIGNATURE)) {
            throw new UploadValidationError(422, 'malware_detected', 'Berkas ditolak: terdeteksi pola malware (EICAR)');
          }
        }
        if (chunk.length >= EICAR_SIGNATURE.length - 1) {
          eicarTail = Buffer.from(chunk.subarray(chunk.length - (EICAR_SIGNATURE.length - 1)));
        } else {
          const combined = Buffer.concat([eicarTail, chunk]);
          const keep = Math.min(combined.length, EICAR_SIGNATURE.length - 1);
          eicarTail = Buffer.from(combined.subarray(combined.length - keep));
        }

        // 2. Kumpulkan header awal (maks 512 byte) untuk deteksi magic-bytes segera
        if (!detected && headerLen < 512) {
          const take = Math.min(chunk.length, 512 - headerLen);
          headerChunks.push(chunk.subarray(0, take));
          headerLen += take;

          if (headerLen >= 16) {
            const headerBuf = Buffer.concat(headerChunks);
            detected = detectMediaFromMagicBytes(headerBuf);
            headerChunks = [];
            if (!detected) {
              throw new UploadValidationError(
                415,
                'unsupported_media_type',
                'Tipe berkas tidak diizinkan (hanya JPEG, PNG, WebP, GIF, MP4, WebM sesuai magic-bytes)'
              );
            }
          }
        }

        // 3. Periksa batas ukuran per tipe secara inkremental saat streaming
        totalBytes += chunk.length;
        const activeLimit = detected
          ? detected.type === 'image'
            ? maxImageBytes
            : maxVideoBytes
          : Math.max(maxImageBytes, maxVideoBytes);

        if (totalBytes > activeLimit) {
          throw new UploadValidationError(
            413,
            'file_too_large',
            `Ukuran berkas melebihi batas maksimum untuk tipe ${detected?.type || 'media'}`
          );
        }

        // 4. Hitung SHA-256 dan tulis chunk ke berkas .part
        hash.update(chunk);
        await fh.write(chunk);
      }

      if ((fileStream as any).truncated) {
        throw new UploadValidationError(413, 'file_too_large', 'Unggahan terpotong karena melebihi batas ukuran');
      }

      if (totalBytes === 0) {
        throw new UploadValidationError(400, 'empty_file', 'Berkas unggahan kosong');
      }

      // Evaluasi magic-bytes jika total ukuran < 16 byte
      if (!detected) {
        const headerBuf = Buffer.concat(headerChunks);
        detected = detectMediaFromMagicBytes(headerBuf);
        if (!detected) {
          throw new UploadValidationError(
            415,
            'unsupported_media_type',
            'Tipe berkas tidak diizinkan (hanya JPEG, PNG, WebP, GIF, MP4, WebM sesuai magic-bytes)'
          );
        }
        const finalLimit = detected.type === 'image' ? maxImageBytes : maxVideoBytes;
        if (totalBytes > finalLimit) {
          throw new UploadValidationError(413, 'file_too_large', 'Ukuran berkas melebihi batas maksimum');
        }
      }

      // 5. Fsync & tutup .part sebelum pemindaian & rename atomik
      await fh.sync();
      await fh.close();
      closed = true;

      // 6. Pemindaian ClamAV (bila terpasang atau CLAMAV_REQUIRED=true)
      const scanRes = await scanFileWithClamAv(partPath);
      if (!scanRes.clean) {
        throw new UploadValidationError(422, 'malware_detected', scanRes.reason || 'Berkas dikarantina oleh pemindai antivirus');
      }

      // 7. Rename atomik ke <sha256>.<ext_dari_magic_bytes> di dalam mediaDir
      const sha256 = hash.digest('hex');
      const finalFilename = `${sha256}.${detected.ext}`;
      const finalPath = safeJoin(this.mediaDir, finalFilename);

      renameSync(partPath, finalPath);
      try {
        const dirFd = openSync(this.mediaDir, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Beberapa filesystem tidak mendukung fsync direktori
      }

      const mediaItem: MediaItem = {
        id: `med-${randomUUID().slice(0, 8)}`,
        name: safeName,
        type: detected.type,
        mime: detected.mime,
        size: totalBytes,
        sha256,
        path: finalPath,
        uploaded_by: uploadedBy ?? null,
        meta: {
          originalName: safeName,
          detectedBy: 'magic-bytes'
        },
        created_at: Date.now()
      };

      await this.db.saveMedia(mediaItem);
      return mediaItem;
    } catch (err) {
      await cleanupPart();
      // Pastikan sisa stream dikonsumsi agar koneksi HTTP tidak menggantung
      if (typeof (fileStream as any).resume === 'function') {
        (fileStream as any).resume();
      }
      throw err;
    }
  }

  saveUploadedBuffer(
    name: string,
    buffer: Buffer,
    mime: string,
    uploadedBy?: string | null
  ): MediaItem {
    const id = `med-${randomUUID().slice(0, 8)}`;
    const sha256 = hashSha256Hex(buffer);
    const detected = detectMediaFromMagicBytes(buffer);
    const resolvedMime = detected ? detected.mime : mime;
    const ext = detected ? detected.ext : extensionFromMimeAllowlist(mime);
    const filename = `${sha256}.${ext}`;
    const filePath = safeJoin(this.mediaDir, filename);
    const safeName = sanitizeOriginalName(name);

    // S0-6: Tulis atomik via .part -> fsync -> rename -> fsync dir (tanpa penulisan langsung ke jalur akhir)
    const partPath = safeJoin(this.partsDir, `${randomUUID()}.part`);
    const fd = openSync(partPath, 'w', 0o600);
    let closed = false;
    try {
      let offset = 0;
      while (offset < buffer.length) {
        offset += writeSync(fd, buffer, offset, buffer.length - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      closed = true;
      renameSync(partPath, filePath);
      try {
        const dirFd = openSync(this.mediaDir, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Beberapa filesystem tidak mendukung fsync direktori
      }
    } catch (err) {
      if (!closed) {
        try {
          closeSync(fd);
        } catch {}
      }
      if (existsSync(partPath)) {
        try {
          unlinkSync(partPath);
        } catch {}
      }
      throw err;
    }

    const type = detected
      ? detected.type
      : resolvedMime.startsWith('video/')
      ? 'video'
      : resolvedMime.startsWith('image/')
      ? 'image'
      : 'doc';

    const mediaItem: MediaItem = {
      id,
      name: safeName,
      type,
      mime: resolvedMime,
      size: buffer.length,
      sha256,
      path: filePath,
      uploaded_by: uploadedBy ?? null,
      meta: {
        originalName: safeName
      },
      created_at: Date.now()
    };

    this.db.saveMedia(mediaItem);
    return mediaItem;
  }

  getAssetStream(
    media: MediaItem,
    rangeHeader?: string
  ): {
    stream: NodeJS.ReadableStream | null;
    statusCode: number;
    headers: Record<string, string | number>;
  } {
    let filePath = media.path;
    try {
      filePath = assertPathInsideDir(this.mediaDir, filePath);
    } catch {
      filePath = '';
    }
    if (!filePath || !existsSync(filePath)) {
      const filename = media.path.includes('/') ? media.path.split('/').pop()! : media.path;
      const inMediaDir = safeJoinExistingFile(this.mediaDir, filename);
      if (inMediaDir) {
        filePath = inMediaDir;
      } else {
        const bySha = safeJoinExistingFile(this.mediaDir, `${media.sha256}.mp4`);
        if (bySha) filePath = bySha;
      }
    }
    filePath = assertPathInsideDir(this.mediaDir, filePath);

    const stat = statSync(filePath);
    const fileSize = stat.size;
    const etag = `"${media.sha256}"`;

    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, fileSize);
      if (parsed.kind === 'unsatisfiable') {
        return {
          stream: null,
          statusCode: 416,
          headers: {
            'Content-Range': `bytes */${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': 0,
            ETag: etag
          }
        };
      }

      if (parsed.kind === 'valid') {
        const { start, end } = parsed;
        const chunksize = end - start + 1;
        const fileStream = createReadStream(filePath, { start, end });

        return {
          stream: fileStream,
          statusCode: 206,
          headers: {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': media.mime,
            'X-Content-Type-Options': 'nosniff',
            ETag: etag
          }
        };
      }
    }

    return {
      stream: createReadStream(filePath),
      statusCode: 200,
      headers: {
        'Content-Length': fileSize,
        'Content-Type': media.mime,
        'X-Content-Type-Options': 'nosniff',
        'Accept-Ranges': 'bytes',
        ETag: etag
      }
    };
  }
}
