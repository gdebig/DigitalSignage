import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_MAX_IMAGE_BYTES = 50 * 1024 * 1024; // 50 MiB (SV-10)
export const DEFAULT_MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB (SV-10)
export const MAX_SANITIZED_FILENAME_LENGTH = 120; // SV-10

// Standar EICAR antivirus test signature (68 bytes)
export const EICAR_SIGNATURE = Buffer.from(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
  'ascii'
);

export type AllowedMediaExt = 'jpg' | 'png' | 'webp' | 'gif' | 'mp4' | 'webm';

export interface DetectedMediaType {
  mime: string;
  ext: AllowedMediaExt;
  type: 'image' | 'video';
}

export class UploadValidationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'UploadValidationError';
  }
}

const ALLOWED_MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
  'M4A ',
  'qt  ',
  'MSNV',
  'dash',
  '3gp4',
  '3gp5',
  '3gp6',
  'f4v ',
  'mp71'
]);

/**
 * SV-10: Deteksi tipe media HANYA dari magic bytes (mengabaikan header Content-Type dan ekstensi klien).
 * Allowlist: jpeg, png, webp, gif, mp4, webm. SVG/HTML/JS/XML dan tipe lain ditolak (return null).
 */
export function detectMediaFromMagicBytes(header: Buffer): DetectedMediaType | null {
  if (!header || header.length < 4) return null;

  // Tolak eksplisit markup/skrip (SVG, XML, HTML, JS) termasuk dengan BOM atau spasi awal
  const headSample = header
    .subarray(0, Math.min(header.length, 256))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (
    headSample.startsWith('<svg') ||
    headSample.startsWith('<?xml') ||
    headSample.startsWith('<!doctype') ||
    headSample.startsWith('<html') ||
    headSample.startsWith('<script')
  ) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png', type: 'image' };
  }

  // JPEG: FF D8 FF
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', type: 'image' };
  }

  // GIF: GIF87a atau GIF89a
  if (header.length >= 6) {
    const ascii6 = header.subarray(0, 6).toString('ascii');
    if (ascii6 === 'GIF87a' || ascii6 === 'GIF89a') {
      return { mime: 'image/gif', ext: 'gif', type: 'image' };
    }
  }

  // WebP: RIFF....WEBP
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: 'webp', type: 'image' };
  }

  // MP4 / ISO BMFF: offset 4..7 == 'ftyp' dan major brand di allowlist
  if (header.length >= 12 && header.subarray(4, 8).toString('ascii') === 'ftyp') {
    const majorBrand = header.subarray(8, 12).toString('ascii');
    if (ALLOWED_MP4_BRANDS.has(majorBrand)) {
      return { mime: 'video/mp4', ext: 'mp4', type: 'video' };
    }
  }

  // WebM / EBML: 1A 45 DF A3
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return { mime: 'video/webm', ext: 'webm', type: 'video' };
  }

  return null;
}

/**
 * SV-10: Sanitasi nama berkas asli dari klien — hanya disimpan sebagai metadata tampilan (≤ 120 karakter),
 * TIDAK PERNAH dipakai sebagai jalur berkas di sistem berkas.
 */
export function sanitizeOriginalName(rawName: string): string {
  if (!rawName || typeof rawName !== 'string') {
    return 'unnamed';
  }
  const cleaned = rawName
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"/\\|?*'`]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '_') {
    return 'unnamed';
  }

  return cleaned.slice(0, MAX_SANITIZED_FILENAME_LENGTH);
}

/**
 * Pemetaan ekstensi aman dari tipe MIME (fallback internal untuk seeding/test buffer).
 * Tidak pernah mengambil ekstensi dari nama berkas klien (menutup SF-03).
 */
export function extensionFromMimeAllowlist(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm'
  };
  return map[String(mime).toLowerCase()] || 'bin';
}

/**
 * SV-11: Pemindaian ClamAV (clamdscan/clamscan) jika terpasang atau CLAMAV_REQUIRED=true.
 * Pola EICAR juga selalu diperiksa langsung saat streaming di MediaService.
 */
export async function scanFileWithClamAv(filePath: string): Promise<{ clean: boolean; reason?: string }> {
  const required = process.env.CLAMAV_REQUIRED === 'true';

  for (const bin of ['clamdscan', 'clamscan']) {
    try {
      await execFileAsync(bin, ['--no-summary', filePath], { timeout: 30_000 });
      return { clean: true };
    } catch (err: any) {
      if (err && err.code === 'ENOENT') {
        continue; // Binary tidak tersedia; coba kandidat berikutnya
      }
      // Exit code 1 pada clamdscan/clamscan berarti malware terdeteksi
      if (err && err.code === 1) {
        return { clean: false, reason: 'Malware terdeteksi oleh ClamAV' };
      }
      if (required) {
        return { clean: false, reason: `Pemindaian ClamAV gagal: ${err?.message || 'unknown error'}` };
      }
      return { clean: true };
    }
  }

  if (required) {
    return { clean: false, reason: 'ClamAV wajib aktif (CLAMAV_REQUIRED=true) tetapi binary tidak ditemukan' };
  }

  return { clean: true };
}
