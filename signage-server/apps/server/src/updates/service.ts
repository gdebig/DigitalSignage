import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { basename, join } from 'node:path';
import { canonicalizeJson, type UpdatesResponse } from '@signage/protocol';

export type ReleaseChannel = 'stable' | 'canary';

export interface ReleaseMetadata extends UpdatesResponse {
  channel: ReleaseChannel;
  platform: string;
  sha256: string;
  size: number;
  filename: string;
  min_version?: string;
  rollback?: boolean;
  sig_alg: 'Ed25519';
  release_key_id: string;
}

export interface PublishReleaseInput {
  platform: string;
  channel?: string;
  version: string;
  min_version?: string;
  notes?: string;
  pub_date?: string;
  filename: string;
  artifact_base64: string;
  signature?: string;
  rollback?: boolean;
  force_rollback?: boolean;
}

export class ReleaseServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ReleaseServiceError';
  }
}

const VALID_PLATFORM = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const VALID_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,127}$/;
const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function compareSemver(a: string, b: string): number {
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
  if (!preA && preB) return 1; // 1.2.0 > 1.2.0-rc.1
  if (preA && !preB) return -1;
  return preA!.localeCompare(preB!, undefined, { numeric: true });
}

export function buildCanonicalReleasePayload(meta: {
  platform: string;
  channel: ReleaseChannel;
  version: string;
  pub_date: string;
  notes: string;
  url: string;
  sha256: string;
  size: number;
  filename: string;
  min_version?: string;
  rollback?: boolean;
}): string {
  return canonicalizeJson({
    platform: meta.platform,
    channel: meta.channel,
    version: meta.version,
    pub_date: meta.pub_date,
    notes: meta.notes,
    url: meta.url,
    sha256: meta.sha256,
    size: meta.size,
    filename: meta.filename,
    ...(meta.min_version ? { min_version: meta.min_version } : {}),
    ...(meta.rollback ? { rollback: true } : {})
  });
}

export function signReleaseMetadata(
  privateKeyPem: string,
  meta: Parameters<typeof buildCanonicalReleasePayload>[0]
): string {
  const payload = buildCanonicalReleasePayload(meta);
  const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), createPrivateKey(privateKeyPem));
  return sig.toString('base64url');
}

export function verifyReleaseSignature(
  publicKeyPem: string,
  meta: ReleaseMetadata
): boolean {
  try {
    if (!meta || !meta.signature) return false;
    const payload = buildCanonicalReleasePayload(meta);
    const sigBuf = Buffer.from(meta.signature, 'base64url');
    if (sigBuf.length === 0) return false;
    return cryptoVerify(null, Buffer.from(payload, 'utf8'), createPublicKey(publicKeyPem), sigBuf);
  } catch {
    return false;
  }
}

export class UpdatesService {
  private readonly releasePrivateKey: KeyObject | null = null;
  private readonly releasePublicKeyPem: string | null = null;
  private readonly releaseKeyId: string | null = null;
  private readonly releasesDir: string | null;
  private readonly artifactsDir: string | null;
  private readonly storePath: string | null;
  private releases: ReleaseMetadata[] = [];

  constructor(releaseSigningKeyPem?: string, storageDir?: string, releasePublicKeyPem?: string) {
    if (releaseSigningKeyPem && releaseSigningKeyPem.trim()) {
      try {
        const pem = releaseSigningKeyPem.replace(/\\n/g, '\n').trim();
        this.releasePrivateKey = createPrivateKey(pem);
        const pubObj = createPublicKey(this.releasePrivateKey);
        this.releasePublicKeyPem = pubObj.export({ type: 'spki', format: 'pem' }).toString();
        this.releaseKeyId = createHash('sha256')
          .update(this.releasePublicKeyPem)
          .digest('hex')
          .slice(0, 16);
      } catch {
        // Kunci rilis tidak valid -> biarkan nonaktif (fail-closed)
        this.releasePrivateKey = null;
        this.releasePublicKeyPem = null;
        this.releaseKeyId = null;
      }
    } else if (releasePublicKeyPem && releasePublicKeyPem.trim()) {
      // SK2-1 / SV-18: Mode kunci publik saja (kunci privat disimpan luring)
      try {
        const pem = releasePublicKeyPem.replace(/\\n/g, '\n').trim();
        const pubObj = createPublicKey(pem);
        this.releasePublicKeyPem = pubObj.export({ type: 'spki', format: 'pem' }).toString();
        this.releaseKeyId = createHash('sha256')
          .update(this.releasePublicKeyPem)
          .digest('hex')
          .slice(0, 16);
      } catch {
        this.releasePublicKeyPem = null;
        this.releaseKeyId = null;
      }
    }

    if (storageDir) {
      this.releasesDir = join(storageDir, 'releases');
      this.artifactsDir = join(this.releasesDir, 'artifacts');
      this.storePath = join(this.releasesDir, 'releases.json');
      this.loadFromDisk();
    } else {
      this.releasesDir = null;
      this.artifactsDir = null;
      this.storePath = null;
    }
  }

  private loadFromDisk(): void {
    if (!this.storePath || !existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8'));
      if (Array.isArray(parsed)) {
        this.releases = parsed;
      }
    } catch {
      this.releases = [];
    }
  }

  private persistToDisk(): void {
    if (!this.releasesDir || !this.storePath) return;
    mkdirSync(this.releasesDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.releases, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.storePath);
  }

  getReleasePublicKeyPem(): string | null {
    return this.releasePublicKeyPem;
  }

  listReleases(): ReleaseMetadata[] {
    return [...this.releases];
  }

  /**
   * SV-18 / S2-2:
   * Mengembalikan metadata rilis bertanda tangan terbaru pada kanal (`stable` / `canary`),
   * atau `null` (-> HTTP 204 No Content) bila belum ada rilis terverifikasi.
   */
  getLatestUpdate(platform: string, rawChannel = 'stable'): ReleaseMetadata | null {
    const channel: ReleaseChannel = rawChannel === 'canary' ? 'canary' : 'stable';
    const matching = this.releases
      .filter((r) => r.platform === platform && r.channel === channel)
      .sort((a, b) => compareSemver(b.version, a.version));
    if (matching.length === 0) return null;

    const candidate = matching[0];
    if (this.releasePublicKeyPem && !verifyReleaseSignature(this.releasePublicKeyPem, candidate)) {
      return null;
    }
    return candidate;
  }

  publishRelease(input: PublishReleaseInput): ReleaseMetadata {
    const platform = String(input.platform || '').trim();
    if (!VALID_PLATFORM.test(platform)) {
      throw new ReleaseServiceError(400, 'invalid_platform', 'Platform rilis tidak valid');
    }

    const rawChannel = String(input.channel || 'stable').trim().toLowerCase();
    if (rawChannel !== 'stable' && rawChannel !== 'canary') {
      throw new ReleaseServiceError(400, 'invalid_channel', 'Kanal rilis hanya boleh stable atau canary');
    }
    const channel: ReleaseChannel = rawChannel;

    const version = String(input.version || '').trim();
    if (!SEMVER_REGEX.test(version)) {
      throw new ReleaseServiceError(400, 'invalid_version', 'Versi rilis wajib berformat semver (mis. 1.2.0)');
    }

    const minVersion = input.min_version !== undefined ? String(input.min_version).trim() : undefined;
    if (minVersion !== undefined && minVersion.length > 0 && !SEMVER_REGEX.test(minVersion)) {
      throw new ReleaseServiceError(400, 'invalid_min_version', 'min_version wajib berformat semver');
    }

    const filename = basename(String(input.filename || '').trim());
    if (!VALID_FILENAME.test(filename)) {
      throw new ReleaseServiceError(400, 'invalid_filename', 'Nama berkas artefak rilis tidak valid');
    }

    if (!input.artifact_base64 || typeof input.artifact_base64 !== 'string') {
      throw new ReleaseServiceError(400, 'missing_artifact', 'artifact_base64 wajib diisi');
    }

    const artifactBuf = Buffer.from(input.artifact_base64, 'base64');
    if (artifactBuf.length === 0) {
      throw new ReleaseServiceError(400, 'empty_artifact', 'Artefak rilis tidak boleh kosong');
    }

    // Anti-downgrade per (platform, channel) kecuali force_rollback eksplisit
    const existingLatest = this.getLatestUpdate(platform, channel);
    if (existingLatest && !input.force_rollback && compareSemver(version, existingLatest.version) <= 0) {
      throw new ReleaseServiceError(
        409,
        'version_downgrade',
        `Versi ${version} tidak lebih baru dari rilis aktif ${existingLatest.version} pada kanal ${channel}`
      );
    }

    if (!this.releasePublicKeyPem || !this.releaseKeyId) {
      throw new ReleaseServiceError(
        503,
        'release_key_unconfigured',
        'RELEASE_SIGNING_PUBLIC_KEY / RELEASE_SIGNING_KEY (Ed25519 terpisah) belum dikonfigurasi pada server'
      );
    }

    const sha256 = createHash('sha256').update(artifactBuf).digest('hex');
    const pubDate = input.pub_date && Number.isFinite(Date.parse(input.pub_date))
      ? input.pub_date
      : new Date().toISOString();
    const notes = String(input.notes || '').trim();
    const url = `/updates/binaries/${filename}`;
    const rollbackFlag = Boolean(input.rollback);

    const unsigned = {
      platform,
      channel,
      version,
      pub_date: pubDate,
      notes,
      url,
      sha256,
      size: artifactBuf.length,
      filename,
      ...(minVersion ? { min_version: minVersion } : {}),
      ...(rollbackFlag ? { rollback: true } : {})
    };

    let signature: string;
    if (input.signature && typeof input.signature === 'string') {
      const candidate: ReleaseMetadata = {
        ...unsigned,
        signature: input.signature.trim(),
        sig_alg: 'Ed25519',
        release_key_id: this.releaseKeyId
      };
      if (!verifyReleaseSignature(this.releasePublicKeyPem, candidate)) {
        throw new ReleaseServiceError(
          400,
          'invalid_release_signature',
          'Tanda tangan Ed25519 rilis tidak valid terhadap kunci publik rilis'
        );
      }
      signature = candidate.signature;
    } else if (this.releasePrivateKey) {
      const payload = buildCanonicalReleasePayload(unsigned);
      signature = cryptoSign(null, Buffer.from(payload, 'utf8'), this.releasePrivateKey).toString('base64url');
    } else {
      throw new ReleaseServiceError(
        400,
        'missing_release_signature',
        'Server hanya memegang kunci publik rilis; tanda tangan Ed25519 luring wajib disertakan'
      );
    }

    // Simpan artefak biner atomik di storageDir/releases/artifacts/<filename>
    if (this.artifactsDir) {
      mkdirSync(this.artifactsDir, { recursive: true, mode: 0o700 });
      const targetPath = join(this.artifactsDir, filename);
      const tmpPath = `${targetPath}.${process.pid}.tmp`;
      writeFileSync(tmpPath, artifactBuf, { mode: 0o600 });
      renameSync(tmpPath, targetPath);
    }

    const record: ReleaseMetadata = {
      ...unsigned,
      signature,
      sig_alg: 'Ed25519',
      release_key_id: this.releaseKeyId
    };

    // Ganti entri bila versi sama diterbitkan ulang, atau tambahkan baru
    this.releases = this.releases.filter(
      (r) => !(r.platform === platform && r.channel === channel && r.version === version)
    );
    this.releases.push(record);
    this.persistToDisk();
    return record;
  }

  deleteRelease(platform: string, channel: string, version: string): boolean {
    const before = this.releases.length;
    this.releases = this.releases.filter(
      (r) => !(r.platform === platform && r.channel === channel && r.version === version)
    );
    if (this.releases.length === before) return false;
    this.persistToDisk();
    return true;
  }

  getVerifiedArtifact(filename: string): { filePath: string; sha256: string; size: number } | null {
    const safeName = basename(String(filename || '').trim());
    if (!VALID_FILENAME.test(safeName) || safeName !== filename) return null;
    if (!this.artifactsDir) return null;

    const meta = this.releases.find((r) => r.filename === safeName);
    if (!meta) return null;

    const filePath = join(this.artifactsDir, safeName);
    if (!existsSync(filePath)) return null;

    const actualSha = createHash('sha256').update(readFileSync(filePath)).digest('hex');
    if (actualSha !== meta.sha256) return null;

    return { filePath, sha256: meta.sha256, size: meta.size };
  }
}
