import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as cryptoVerify
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync
} from 'node:fs';
import { basename, join } from 'node:path';
import { canonicalizeJson } from '@signage/protocol';
import { writeAtomicSecureFile, readJsonWithBackup } from './storage.js';
import type { HostEventQueue } from './event-queue.js';

export interface SignedReleaseBundle {
  platform: string;
  channel: 'stable' | 'canary';
  version: string;
  pub_date: string;
  notes: string;
  url: string;
  sha256: string;
  size: number;
  filename: string;
  signature: string;
  sig_alg: 'Ed25519';
}

export interface UpdateStateRecord {
  currentVersion: string;
  previousVersion: string | null;
  pendingVerification: boolean;
  bootFailures: number;
  updatedAt: number;
}

export interface BootAttemptResult {
  rolledBack: boolean;
  rolledBackTo?: string;
  currentVersion: string;
  bootFailures: number;
}

export interface LinuxReleaseUpdaterOptions {
  installRoot: string;
  stateDir: string;
  releasePublicKeyPem: string;
  eventQueue?: HostEventQueue;
  maxBootFailures?: number;
}

const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SAFE_VERSION_REGEX = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

function compareSemver(a: string, b: string): number {
  const ma = SEMVER_REGEX.exec(a.trim());
  const mb = SEMVER_REGEX.exec(b.trim());
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const preA = ma[4];
  const preB = mb[4];
  if (!preA && !preB) return 0;
  if (!preA && preB) return 1;
  if (preA && !preB) return -1;
  return preA!.localeCompare(preB!, undefined, { numeric: true });
}

export function verifySignedReleaseBundle(
  publicKeyPem: string,
  bundle: SignedReleaseBundle
): boolean {
  try {
    if (!publicKeyPem || !bundle || bundle.sig_alg !== 'Ed25519' || !bundle.signature) {
      return false;
    }
    const payload = canonicalizeJson({
      platform: bundle.platform,
      channel: bundle.channel,
      version: bundle.version,
      pub_date: bundle.pub_date,
      notes: bundle.notes,
      url: bundle.url,
      sha256: bundle.sha256,
      size: bundle.size,
      filename: bundle.filename
    });
    const sigBuf = Buffer.from(bundle.signature, 'base64url');
    if (sigBuf.length === 0) return false;
    return cryptoVerify(null, Buffer.from(payload, 'utf8'), createPublicKey(publicKeyPem), sigBuf);
  } catch {
    return false;
  }
}

/**
 * Menukar symlink `current` secara atomik melalui symlink temporer + `renameSync` (POSIX atomic replace).
 */
function atomicSwapSymlink(linkPath: string, targetPath: string): void {
  const tmpLink = `${linkPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  symlinkSync(targetPath, tmpLink);
  renameSync(tmpLink, linkPath);
}

/**
 * N2-2 / AN-09 / ND-17:
 * Pengelola rilis Linux atomik (`releases/<ver>` + symlink `current`) dengan:
 * - verifikasi tanda tangan Ed25519 terpisah + SHA-256 + anti-downgrade,
 * - rollback otomatis setelah `maxBootFailures` (default 3) kegagalan start berturut-turut,
 * - pencatatan event `update_rollback` ke `HostEventQueue` (`events/queue.jsonl`).
 */
export class LinuxReleaseUpdater {
  private readonly releasesDir: string;
  private readonly currentLinkPath: string;
  private readonly statePath: string;
  private readonly maxBootFailures: number;

  constructor(private readonly options: LinuxReleaseUpdaterOptions) {
    this.releasesDir = join(options.installRoot, 'releases');
    this.currentLinkPath = join(options.installRoot, 'current');
    this.statePath = join(options.stateDir, 'update-state.json');
    this.maxBootFailures = Math.max(1, options.maxBootFailures ?? 3);
  }

  getActiveVersionFromSymlink(): string {
    try {
      if (existsSync(this.currentLinkPath) && lstatSync(this.currentLinkPath).isSymbolicLink()) {
        const target = readlinkSync(this.currentLinkPath);
        const verFile = join(target, 'version.txt');
        if (existsSync(verFile)) {
          return readFileSync(verFile, 'utf8').trim();
        }
        return basename(target);
      }
    } catch {
      // fallback ke state
    }
    return this.getState()?.currentVersion || '0.0.0';
  }

  getState(): UpdateStateRecord | null {
    return readJsonWithBackup<UpdateStateRecord>(this.statePath);
  }

  private saveState(state: UpdateStateRecord): void {
    writeAtomicSecureFile(this.statePath, JSON.stringify(state, null, 2), { backup: true });
  }

  applyRelease(
    bundle: SignedReleaseBundle,
    artifactBytes: Buffer,
    options: { allowDowngrade?: boolean } = {}
  ): UpdateStateRecord {
    if (!SAFE_VERSION_REGEX.test(bundle.version) || !SEMVER_REGEX.test(bundle.version)) {
      throw new Error(`Versi rilis tidak valid: ${bundle.version}`);
    }

    // 1. Verifikasi tanda tangan Ed25519 terhadap kunci publik rilis terpisah
    if (!verifySignedReleaseBundle(this.options.releasePublicKeyPem, bundle)) {
      throw new Error('Release Ed25519 signature verification failed');
    }

    // 2. Verifikasi ukuran & integritas SHA-256 artefak
    const actualSha = createHash('sha256').update(artifactBytes).digest('hex');
    if (artifactBytes.length !== bundle.size || actualSha !== bundle.sha256) {
      throw new Error(`Release artifact SHA-256 mismatch (expected ${bundle.sha256}, actual ${actualSha})`);
    }

    // 3. Anti-downgrade
    const activeVersion = this.getActiveVersionFromSymlink();
    if (!options.allowDowngrade && activeVersion !== '0.0.0' && compareSemver(bundle.version, activeVersion) <= 0) {
      throw new Error(`Release version downgrade rejected (${bundle.version} <= ${activeVersion})`);
    }

    // 4. Pemasangan atomik ke releases/<ver> lewat direktori staging + rename
    mkdirSync(this.releasesDir, { recursive: true, mode: 0o755 });
    const targetReleaseDir = join(this.releasesDir, bundle.version);
    const stagingDir = join(
      this.releasesDir,
      `.${bundle.version}.${process.pid}.${randomBytes(4).toString('hex')}.staging`
    );

    mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
    try {
      writeAtomicSecureFile(join(stagingDir, 'artifact.bin'), artifactBytes, { backup: false });
      writeAtomicSecureFile(join(stagingDir, 'version.txt'), bundle.version, { backup: false });
      writeAtomicSecureFile(join(stagingDir, 'release.json'), JSON.stringify(bundle, null, 2), {
        backup: false
      });

      if (existsSync(targetReleaseDir)) {
        rmSync(targetReleaseDir, { recursive: true, force: true });
      }
      renameSync(stagingDir, targetReleaseDir);
    } catch (err) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }

    // 5. Tukar symlink `current` secara atomik
    atomicSwapSymlink(this.currentLinkPath, targetReleaseDir);

    const newState: UpdateStateRecord = {
      currentVersion: bundle.version,
      previousVersion: activeVersion !== '0.0.0' && activeVersion !== bundle.version ? activeVersion : null,
      pendingVerification: true,
      bootFailures: 0,
      updatedAt: Date.now()
    };
    this.saveState(newState);
    return newState;
  }

  /**
   * Dipanggil pada awal setiap upaya start proses host.
   * Bila rilis baru belum dikonfirmasi sehat (`pendingVerification`) dan telah gagal
   * mencapai `maxBootFailures` (default 3), lakukan rollback atomik ke `previousVersion`
   * dan catat event `update_rollback`.
   */
  recordBootAttempt(): BootAttemptResult {
    const state = this.getState();
    const activeVersion = this.getActiveVersionFromSymlink();

    if (!state || !state.pendingVerification) {
      return {
        rolledBack: false,
        currentVersion: activeVersion,
        bootFailures: 0
      };
    }

    const nextFailures = state.bootFailures + 1;
    if (nextFailures >= this.maxBootFailures && state.previousVersion) {
      const prevDir = join(this.releasesDir, state.previousVersion);
      if (existsSync(prevDir)) {
        const failedVersion = state.currentVersion;
        const targetPrev = state.previousVersion;
        atomicSwapSymlink(this.currentLinkPath, prevDir);

        const rolledState: UpdateStateRecord = {
          currentVersion: targetPrev,
          previousVersion: null,
          pendingVerification: false,
          bootFailures: 0,
          updatedAt: Date.now()
        };
        this.saveState(rolledState);

        this.options.eventQueue?.enqueue({
          id: `update-rollback-${randomUUID()}`,
          payload: {
            kind: 'update_rollback',
            detail: {
              from_version: failedVersion,
              to_version: targetPrev,
              failures: nextFailures,
              reason: 'start_failures_threshold'
            }
          },
          ts: Date.now()
        });

        return {
          rolledBack: true,
          rolledBackTo: targetPrev,
          currentVersion: targetPrev,
          bootFailures: nextFailures
        };
      }
    }

    this.saveState({
      ...state,
      bootFailures: nextFailures,
      updatedAt: Date.now()
    });
    return {
      rolledBack: false,
      currentVersion: state.currentVersion,
      bootFailures: nextFailures
    };
  }

  /**
   * Mengonfirmasi bahwa rilis baru berhasil menyala dan sehat; membatalkan status `pendingVerification`.
   */
  markBootHealthy(): void {
    const state = this.getState();
    if (!state || !state.pendingVerification) return;
    this.saveState({
      ...state,
      pendingVerification: false,
      bootFailures: 0,
      updatedAt: Date.now()
    });
  }
}
