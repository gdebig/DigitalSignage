import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSecureDir, writeAtomicSecureFile } from './storage.js';

export type TpmCommandRunner = (cmd: string, args: string[], input?: Buffer | string) => Buffer;

export interface Tpm2KeySealerOptions {
  stateDir: string;
  devicePath?: string;
  commandRunner?: TpmCommandRunner;
}

export interface Tpm2Status {
  available: boolean;
  sealed: boolean;
  mode: 'tpm2' | 'software';
  devicePath: string;
}

export interface Tpm2SealMetadata {
  version: 1;
  mode: 'tpm2';
  hierarchy: 'owner';
  pub_file: string;
  priv_file: string;
  pub_sha256: string;
  priv_sha256: string;
  sealed_at: number;
}

function defaultTpmCommandRunner(cmd: string, args: string[], input?: Buffer | string): Buffer {
  return execFileSync(cmd, args, {
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 15_000
  });
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * SN2-2 / ND-06: Mendeteksi ketersediaan TPM 2.0 Resource Manager (`/dev/tpmrm0`) dan `tpm2-tools`.
 */
export function isTpm2Available(
  devicePath = '/dev/tpmrm0',
  hasCustomRunner = false
): boolean {
  if (!existsSync(devicePath)) {
    return false;
  }
  if (hasCustomRunner) {
    return true;
  }
  try {
    execFileSync('tpm2_createprimary', ['--version'], { stdio: 'ignore', timeout: 3000 });
    execFileSync('tpm2_unseal', ['--version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * SN2-2 / ND-06 (Profil B, opsional):
 * Menyegel kunci privat ECDSA P-256 perangkat (`keys/device.key`) ke chip TPM 2.0
 * melalui `tpm2-tools` (`tpm2_createprimary` + `tpm2_create` + `tpm2_load` + `tpm2_unseal`)
 * tanpa pernah memanggil shell dan dengan verifikasi integritas SHA-256 atas blob tersegel.
 * Jatuh ke mode `software` secara aman pada perangkat tanpa TPM 2.0 (Profil A).
 */
export class Tpm2KeySealer {
  private readonly keysDir: string;
  private readonly devicePath: string;
  private readonly runner: TpmCommandRunner;
  private readonly hasCustomRunner: boolean;
  private readonly pubBlobPath: string;
  private readonly privBlobPath: string;
  private readonly metaPath: string;

  constructor(options: Tpm2KeySealerOptions) {
    this.keysDir = join(options.stateDir, 'keys');
    ensureSecureDir(this.keysDir);
    this.devicePath = options.devicePath ?? '/dev/tpmrm0';
    this.hasCustomRunner = Boolean(options.commandRunner);
    this.runner = options.commandRunner ?? defaultTpmCommandRunner;
    this.pubBlobPath = join(this.keysDir, 'device.key.tpm.pub');
    this.privBlobPath = join(this.keysDir, 'device.key.tpm.priv');
    this.metaPath = join(this.keysDir, 'tpm-sealed.json');
  }

  getStatus(): Tpm2Status {
    const available = isTpm2Available(this.devicePath, this.hasCustomRunner);
    const sealed = existsSync(this.metaPath) && existsSync(this.pubBlobPath) && existsSync(this.privBlobPath);
    return {
      available,
      sealed,
      mode: available ? 'tpm2' : 'software',
      devicePath: this.devicePath
    };
  }

  sealPrivateKey(
    privateKeyPem: string,
    options: { removePlaintextPath?: string } = {}
  ): { mode: 'tpm2'; metaPath: string; pubBlobPath: string; privBlobPath: string } {
    if (!isTpm2Available(this.devicePath, this.hasCustomRunner)) {
      throw new Error(`TPM 2.0 tidak tersedia pada ${this.devicePath}`);
    }
    if (!privateKeyPem || !privateKeyPem.includes('PRIVATE KEY')) {
      throw new Error('Kunci privat PEM tidak valid untuk disegel ke TPM 2.0');
    }

    ensureSecureDir(this.keysDir);
    const tmpWork = mkdtempSync(join(tmpdir(), 'signage-tpm-seal-'));
    try {
      const primaryCtx = join(tmpWork, 'primary.ctx');
      const tmpPub = join(tmpWork, 'sealed.pub');
      const tmpPriv = join(tmpWork, 'sealed.priv');

      // 1. Buat konteks primary pada owner hierarchy
      this.runner('tpm2_createprimary', ['-C', 'o', '-g', 'sha256', '-G', 'rsa', '-c', primaryCtx]);

      // 2. Segel PEM kunci privat lewat stdin (`-i -`) agar tidak pernah tertulis ke argumen proses (ND-16)
      this.runner(
        'tpm2_create',
        ['-C', primaryCtx, '-i', '-', '-u', tmpPub, '-r', tmpPriv],
        Buffer.from(privateKeyPem, 'utf8')
      );

      const pubBuf = readFileSync(tmpPub);
      const privBuf = readFileSync(tmpPriv);

      writeAtomicSecureFile(this.pubBlobPath, pubBuf, { backup: false });
      writeAtomicSecureFile(this.privBlobPath, privBuf, { backup: false });
      chmodSync(this.pubBlobPath, 0o600);
      chmodSync(this.privBlobPath, 0o600);

      const metadata: Tpm2SealMetadata = {
        version: 1,
        mode: 'tpm2',
        hierarchy: 'owner',
        pub_file: 'device.key.tpm.pub',
        priv_file: 'device.key.tpm.priv',
        pub_sha256: sha256Hex(pubBuf),
        priv_sha256: sha256Hex(privBuf),
        sealed_at: Date.now()
      };
      writeAtomicSecureFile(this.metaPath, JSON.stringify(metadata, null, 2), { backup: true });
      chmodSync(this.metaPath, 0o600);

      // 3. Hapus berkas kunci plaintext bila diminta (overwrite nol best-effort + unlink)
      if (options.removePlaintextPath && existsSync(options.removePlaintextPath)) {
        try {
          const size = readFileSync(options.removePlaintextPath).length;
          writeFileSync(options.removePlaintextPath, Buffer.alloc(Math.max(1, size), 0), { mode: 0o600 });
        } catch {
          // ignore best-effort overwrite
        }
        unlinkSync(options.removePlaintextPath);
      }

      return {
        mode: 'tpm2',
        metaPath: this.metaPath,
        pubBlobPath: this.pubBlobPath,
        privBlobPath: this.privBlobPath
      };
    } finally {
      rmSync(tmpWork, { recursive: true, force: true });
    }
  }

  unsealPrivateKey(): string {
    if (!isTpm2Available(this.devicePath, this.hasCustomRunner)) {
      throw new Error(`TPM 2.0 tidak tersedia pada ${this.devicePath}`);
    }
    if (!existsSync(this.metaPath) || !existsSync(this.pubBlobPath) || !existsSync(this.privBlobPath)) {
      throw new Error('Artefak kunci tersegel TPM 2.0 tidak ditemukan');
    }

    const meta = JSON.parse(readFileSync(this.metaPath, 'utf8')) as Tpm2SealMetadata;
    const pubBuf = readFileSync(this.pubBlobPath);
    const privBuf = readFileSync(this.privBlobPath);

    if (sha256Hex(pubBuf) !== meta.pub_sha256 || sha256Hex(privBuf) !== meta.priv_sha256) {
      throw new Error('TPM 2.0 sealed blob integrity SHA-256 check failed (tampered)');
    }

    const tmpWork = mkdtempSync(join(tmpdir(), 'signage-tpm-unseal-'));
    try {
      const primaryCtx = join(tmpWork, 'primary.ctx');
      const objCtx = join(tmpWork, 'obj.ctx');

      this.runner('tpm2_createprimary', ['-C', 'o', '-g', 'sha256', '-G', 'rsa', '-c', primaryCtx]);
      this.runner('tpm2_load', ['-C', primaryCtx, '-u', this.pubBlobPath, '-r', this.privBlobPath, '-c', objCtx]);
      const unsealed = this.runner('tpm2_unseal', ['-c', objCtx]);
      return unsealed.toString('utf8');
    } finally {
      rmSync(tmpWork, { recursive: true, force: true });
    }
  }
}
