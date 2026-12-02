import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export class PathTraversalError extends Error {
  public readonly statusCode = 403;
  public readonly code = 'path_traversal';

  constructor(message = 'Akses jalur berkas ditolak (path traversal)') {
    super(message);
    this.name = 'PathTraversalError';
  }
}

function validateRelativeSegments(input: string): void {
  if (!input || typeof input !== 'string') {
    throw new PathTraversalError('Jalur berkas kosong atau tidak valid');
  }

  // Tolak byte NUL dan backslash (lintas platform)
  if (input.includes('\0') || input.includes('\\')) {
    throw new PathTraversalError('Karakter terlarang pada jalur berkas');
  }

  // Tolak path absolut Unix maupun Windows drive prefix (mis. C:)
  if (input.startsWith('/') || /^[a-zA-Z]:/.test(input)) {
    throw new PathTraversalError('Jalur absolut tidak diizinkan');
  }

  // Tolak segmen '..' atau '.' pada jalur relatif
  const segments = input.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new PathTraversalError('Segmen traversal tidak diizinkan');
    }
  }
}

/**
 * SV-12 — Fungsi tunggal penyambungan jalur berkas aman.
 * Memastikan hasil `resolve(baseDir, relPath)` selalu berada ketat di dalam `resolve(baseDir) + sep`,
 * menolak byte NUL, backslash, path absolut, serta segmen `..` baik mentah maupun URL-encoded.
 */
export function safeJoin(baseDir: string, relPath: string): string {
  if (!baseDir || typeof baseDir !== 'string' || baseDir.includes('\0')) {
    throw new PathTraversalError('Direktori dasar tidak valid');
  }

  validateRelativeSegments(relPath);

  // Periksa juga bentuk terdekode (menangkap %2e%2e%2f, %00, %5c, maupun double-encoding)
  let current = relPath;
  for (let pass = 0; pass < 2; pass++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      throw new PathTraversalError('Encoding URI pada jalur berkas tidak valid');
    }
    if (decoded === current) break;
    validateRelativeSegments(decoded);
    current = decoded;
  }

  const resolvedBase = resolve(baseDir);
  const basePrefix = resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep;
  const resolvedTarget = resolve(resolvedBase, relPath);

  if (!resolvedTarget.startsWith(basePrefix)) {
    throw new PathTraversalError('Jalur berkas keluar dari direktori yang diizinkan');
  }

  return resolvedTarget;
}

/**
 * Memastikan berkas yang sudah ada berada di dalam `baseDir` termasuk setelah
 * resolusi symlink (`realpathSync`) dan benar-benar berupa berkas reguler (`isFile()`).
 * Mengembalikan `null` jika berkas tidak ditemukan; melempar `PathTraversalError` jika keluar batas.
 */
export function safeJoinExistingFile(baseDir: string, relPath: string): string | null {
  const candidate = safeJoin(baseDir, relPath);
  if (!existsSync(candidate)) {
    return null;
  }

  const realBase = realpathSync(resolve(baseDir));
  const realBasePrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
  const realTarget = realpathSync(candidate);

  if (!realTarget.startsWith(realBasePrefix)) {
    throw new PathTraversalError('Symlink mengarah keluar dari direktori yang diizinkan');
  }

  const stat = statSync(realTarget);
  if (!stat.isFile()) {
    throw new PathTraversalError('Target bukan berkas reguler');
  }

  return realTarget;
}

/**
 * Memverifikasi jalur berkas yang sudah ada berada di dalam `baseDir` (termasuk realpath).
 */
export function assertPathInsideDir(baseDir: string, candidatePath: string): string {
  if (!candidatePath || candidatePath.includes('\0')) {
    throw new PathTraversalError('Jalur berkas tidak valid');
  }
  const resolvedBase = resolve(baseDir);
  const basePrefix = resolvedBase.endsWith(sep) ? resolvedBase : resolvedBase + sep;
  const resolvedTarget = resolve(candidatePath);

  if (!resolvedTarget.startsWith(basePrefix)) {
    throw new PathTraversalError('Jalur berkas berada di luar direktori yang diizinkan');
  }

  if (existsSync(resolvedTarget)) {
    const realBase = realpathSync(resolvedBase);
    const realBasePrefix = realBase.endsWith(sep) ? realBase : realBase + sep;
    const realTarget = realpathSync(resolvedTarget);
    if (!realTarget.startsWith(realBasePrefix)) {
      throw new PathTraversalError('Symlink mengarah keluar dari direktori yang diizinkan');
    }
    return realTarget;
  }

  return resolvedTarget;
}
