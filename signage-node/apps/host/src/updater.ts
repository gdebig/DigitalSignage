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
  min_version?: string;
  rollback?: boolean;
  pub_date: string;
  notes: string;
  url: string;
  sha256: string;
  size: number;
  filename: string;
  signature: string;
  sig_alg: 'Ed25519';
}

export interface MaintenanceWindow {
  start: string; // HH:MM
  end: string; // HH:MM
  tz?: string;
}

export interface FeedCheckOptions {
  feedUrl: string;
  baseUrl?: string;
  fetchImpl?: (url: string) => Promise<Response>;
  maintenanceWindow?: MaintenanceWindow;
  nowMs?: number;
}

export interface FeedCheckResult {
  status: 'up_to_date' | 'applied' | 'deferred' | 'rejected' | 'no_update';
  version?: string;
  reason?: string;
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

const UPDATE_CHECK_BASE_INTERVAL_MS = 6 * 3600 * 1000;
const UPDATE_CHECK_JITTER_RATIO = 0.1;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * SN2-1 / ND-17: Menghitung jeda pemeriksaan pembaruan 6 jam ± 10% jitter.
 */
export function computeNextUpdateCheckMs(rng: () => number = Math.random): number {
  const clamped = Math.min(1, Math.max(0, rng()));
  const factor = 1 + (clamped * 2 - 1) * UPDATE_CHECK_JITTER_RATIO;
  return Math.round(UPDATE_CHECK_BASE_INTERVAL_MS * factor);
}

function parseHhMmToMinutes(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * SN2-1 / ND-17: Memeriksa apakah waktu saat ini berada di dalam jendela pemeliharaan.
 * Mendukung jendela normal (02:00-04:00) maupun lintas tengah malam (23:00-03:00).
 */
export function isWithinMaintenanceWindow(
  window: MaintenanceWindow | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!window) return true;
  const startMin = parseHhMmToMinutes(window.start);
  const endMin = parseHhMmToMinutes(window.end);
  if (startMin === null || endMin === null) return false;

  const tz = window.tz || 'UTC';
  let hour = 0;
  let minute = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour12: false,
      hour: '2-digit',
      minute: '2-digit'
    }).formatToParts(new Date(nowMs));
    hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
    minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  } catch {
    const d = new Date(nowMs);
    hour = d.getUTCHours();
    minute = d.getUTCMinutes();
  }
  const nowMin = hour * 60 + minute;
  if (startMin <= endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  return nowMin >= startMin || nowMin < endMin;
}

function extractFirstPayloadLine(minisignText: string): string | null {
  for (const rawLine of String(minisignText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('untrusted comment:') || line.startsWith('trusted comment:')) continue;
    return line;
  }
  return null;
}

/**
 * SN2-1 / ND-17: Verifikasi tanda tangan format minisign Ed25519 (pure Ed25519 `Ed`)
 * menggunakan kunci publik minisign yang tertanam di paket node.
 */
export function verifyMinisignEd25519(
  minisignPublicKeyText: string,
  message: Buffer | Uint8Array,
  minisignSignatureText: string
): boolean {
  try {
    const pubLine = extractFirstPayloadLine(minisignPublicKeyText);
    const sigLine = extractFirstPayloadLine(minisignSignatureText);
    if (!pubLine || !sigLine) return false;

    const pubBuf = Buffer.from(pubLine, 'base64');
    const sigBuf = Buffer.from(sigLine, 'base64');
    // Minisign pubkey: 2 byte alg ('Ed') + 8 byte keyId + 32 byte raw Ed25519 pubkey = 42 byte
    // Minisign sig:    2 byte alg ('Ed') + 8 byte keyId + 64 byte Ed25519 sig      = 74 byte
    if (pubBuf.length !== 42 || sigBuf.length !== 74) return false;
    if (pubBuf.subarray(0, 2).toString('ascii') !== 'Ed') return false;
    if (sigBuf.subarray(0, 2).toString('ascii') !== 'Ed') return false;

    const pubKeyId = pubBuf.subarray(2, 10);
    const sigKeyId = sigBuf.subarray(2, 10);
    if (!pubKeyId.equals(sigKeyId)) return false;

    const rawPub32 = pubBuf.subarray(10, 42);
    const rawSig64 = sigBuf.subarray(10, 74);
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawPub32]);
    const pubKeyObj = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    return cryptoVerify(null, Buffer.from(message), pubKeyObj, rawSig64);
  } catch {
    return false;
  }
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
      filename: bundle.filename,
      ...(bundle.min_version ? { min_version: bundle.min_version } : {}),
      ...(bundle.rollback ? { rollback: true } : {})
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

    // 3. Anti-downgrade & verifikasi min_version (ND-17 / SEC-T42)
    const activeVersion = this.getActiveVersionFromSymlink();
    if (
      bundle.min_version &&
      activeVersion !== '0.0.0' &&
      compareSemver(activeVersion, bundle.min_version) < 0
    ) {
      throw new Error(
        `Release min_version requirement not met (active ${activeVersion} < required ${bundle.min_version})`
      );
    }

    const signedRollbackAllowed = bundle.rollback === true;
    if (
      !options.allowDowngrade &&
      !signedRollbackAllowed &&
      activeVersion !== '0.0.0' &&
      compareSemver(bundle.version, activeVersion) <= 0
    ) {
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
   * SN2-1 / ND-17: Mengambil metadata rilis dari umpan terkonfigurasi, memverifikasi tanda tangan
   * dengan kunci publik rilis yang TERTANAM di node, memeriksa `min_version` & jendela pemeliharaan,
   * mengunduh artefak, dan memasangnya secara atomik.
   */
  async checkAndApplyFromFeed(opts: FeedCheckOptions): Promise<FeedCheckResult> {
    const fetcher = opts.fetchImpl ?? fetch;
    const res = await fetcher(opts.feedUrl);
    if (res.status === 204 || res.status === 404) {
      return { status: 'no_update' };
    }
    if (!res.ok) {
      return { status: 'rejected', reason: `feed_http_${res.status}` };
    }

    const bundle = (await res.json()) as SignedReleaseBundle;
    // 1. Verifikasi tanda tangan terhadap kunci publik tertanam SEBELUM mengunduh artefak
    if (!verifySignedReleaseBundle(this.options.releasePublicKeyPem, bundle)) {
      return { status: 'rejected', reason: 'invalid_release_signature' };
    }

    const activeVersion = this.getActiveVersionFromSymlink();
    if (bundle.min_version && activeVersion !== '0.0.0' && compareSemver(activeVersion, bundle.min_version) < 0) {
      return {
        status: 'rejected',
        reason: `min_version_not_met:${activeVersion}<${bundle.min_version}`
      };
    }

    if (!bundle.rollback && activeVersion !== '0.0.0' && compareSemver(bundle.version, activeVersion) <= 0) {
      return { status: 'up_to_date', version: activeVersion };
    }

    // 2. Hormati jendela pemeliharaan agar layar aktif tidak terganggu saat jam operasional
    if (opts.maintenanceWindow && !isWithinMaintenanceWindow(opts.maintenanceWindow, opts.nowMs ?? Date.now())) {
      return { status: 'deferred', version: bundle.version, reason: 'outside_maintenance_window' };
    }

    // 3. Unduh artefak biner & terapkan secara atomik
    const artifactUrl = /^https?:\/\//i.test(bundle.url)
      ? bundle.url
      : `${(opts.baseUrl || new URL(opts.feedUrl).origin).replace(/\/+$/, '')}${bundle.url.startsWith('/') ? '' : '/'}${bundle.url}`;

    const binRes = await fetcher(artifactUrl);
    if (!binRes.ok) {
      return { status: 'rejected', reason: `artifact_http_${binRes.status}` };
    }
    const artifactBytes = Buffer.from(await binRes.arrayBuffer());

    try {
      const state = this.applyRelease(bundle, artifactBytes);
      return { status: 'applied', version: state.currentVersion };
    } catch (err: any) {
      return { status: 'rejected', reason: err?.message || 'apply_failed' };
    }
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
