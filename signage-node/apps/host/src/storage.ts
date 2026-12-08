import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { signP1363 } from '@signage/protocol';

const VALID_KV_KEY = /^[a-zA-Z0-9._:-]{1,128}$/;

export function ensureSecureDir(dir: string): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // abaikan di FS yang tidak mendukung chmod
  }
}

function fsyncDirectory(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // beberapa FS tidak mendukung fsync direktori
  }
}

/**
 * Penulisan berkas atomik aman (ND-16 / DEC-007):
 * tulis `.tmp` (0600) -> fsync -> cadangkan file lama ke `.bak` (0600) -> rename atomik -> fsync dir.
 */
export function writeAtomicSecureFile(
  filePath: string,
  content: string | Buffer,
  options: { backup?: boolean } = {}
): void {
  const dir = dirname(filePath);
  ensureSecureDir(dir);

  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;

  if (options.backup && existsSync(filePath)) {
    const existing = readFileSync(filePath);
    const bakTmp = `${filePath}.bak.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const bakFd = openSync(bakTmp, 'w', 0o600);
    try {
      writeSync(bakFd, existing);
      fsyncSync(bakFd);
    } finally {
      closeSync(bakFd);
    }
    chmodSync(bakTmp, 0o600);
    renameSync(bakTmp, `${filePath}.bak`);
  }

  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmpPath, 'w', 0o600);
  try {
    writeSync(fd, buf);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);

  // N1-9 / T-16: pastikan penulisan pertama pun langsung memiliki cadangan `.bak` atomik
  if (options.backup && !existsSync(`${filePath}.bak`)) {
    const seedBakTmp = `${filePath}.bak.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const seedFd = openSync(seedBakTmp, 'w', 0o600);
    try {
      writeSync(seedFd, buf);
      fsyncSync(seedFd);
    } finally {
      closeSync(seedFd);
    }
    chmodSync(seedBakTmp, 0o600);
    renameSync(seedBakTmp, `${filePath}.bak`);
  }

  fsyncDirectory(dir);
}

/**
 * Membaca berkas JSON dengan pemulihan otomatis dari `.bak` bila berkas utama terpotong/korup.
 */
export function readJsonWithBackup<T>(filePath: string): T | null {
  const tryParse = (path: string): { ok: true; value: T } | { ok: false } => {
    if (!existsSync(path)) return { ok: false };
    try {
      const raw = readFileSync(path, 'utf8');
      if (!raw.trim()) return { ok: false };
      return { ok: true, value: JSON.parse(raw) as T };
    } catch {
      return { ok: false };
    }
  };

  const primary = tryParse(filePath);
  if (primary.ok) return primary.value;

  const backup = tryParse(`${filePath}.bak`);
  if (backup.ok) {
    // Pulihkan berkas utama secara atomik dari cadangan valid
    try {
      writeAtomicSecureFile(filePath, JSON.stringify(backup.value, null, 2), { backup: false });
    } catch {
      // tetap kembalikan nilai dari cadangan
    }
    return backup.value;
  }

  return null;
}

export class HostStateStore {
  private readonly keysDir: string;
  private readonly manifestsDir: string;
  private readonly privateKeyPath: string;
  private readonly publicKeyPath: string;
  private readonly identityPath: string;
  private readonly kvPath: string;
  private readonly activeManifestPath: string;
  private readonly prevManifestPath: string;

  private cachedPrivatePem: string | null = null;
  private cachedPublicJwk: JsonWebKey | null = null;

  constructor(public readonly stateDir: string) {
    ensureSecureDir(stateDir);
    this.keysDir = join(stateDir, 'keys');
    this.manifestsDir = join(stateDir, 'manifests');
    ensureSecureDir(this.keysDir);
    ensureSecureDir(this.manifestsDir);
    this.privateKeyPath = join(this.keysDir, 'device.key');
    this.publicKeyPath = join(this.keysDir, 'device.pub.json');
    this.identityPath = join(stateDir, 'identity.json');
    this.kvPath = join(stateDir, 'kv.json');
    this.activeManifestPath = join(this.manifestsDir, 'active.json');
    this.prevManifestPath = join(this.manifestsDir, 'active.prev.json');
  }

  private ensureKeyPair(): { privatePem: string; publicJwk: JsonWebKey } {
    if (this.cachedPrivatePem && this.cachedPublicJwk) {
      return { privatePem: this.cachedPrivatePem, publicJwk: this.cachedPublicJwk };
    }

    if (existsSync(this.privateKeyPath)) {
      const privatePem = readFileSync(this.privateKeyPath, 'utf8');
      const pubKeyObj = createPublicKey(privatePem);
      const rawJwk = pubKeyObj.export({ format: 'jwk' }) as JsonWebKey;
      const publicJwk: JsonWebKey = {
        kty: rawJwk.kty,
        crv: rawJwk.crv,
        x: rawJwk.x,
        y: rawJwk.y
      };
      this.cachedPrivatePem = privatePem;
      this.cachedPublicJwk = publicJwk;
      return { privatePem, publicJwk };
    }

    const { publicKey, privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const rawJwk = createPublicKey(publicKey).export({ format: 'jwk' }) as JsonWebKey;
    const publicJwk: JsonWebKey = {
      kty: rawJwk.kty,
      crv: rawJwk.crv,
      x: rawJwk.x,
      y: rawJwk.y
    };

    writeAtomicSecureFile(this.privateKeyPath, privateKey, { backup: false });
    writeAtomicSecureFile(this.publicKeyPath, JSON.stringify(publicJwk, null, 2), { backup: false });

    this.cachedPrivatePem = privateKey;
    this.cachedPublicJwk = publicJwk;
    return { privatePem: privateKey, publicJwk };
  }

  public getPublicKeyJwk(): JsonWebKey {
    return { ...this.ensureKeyPair().publicJwk };
  }

  public signP1363(data: string | Uint8Array): string {
    const { privatePem } = this.ensureKeyPair();
    return signP1363(privatePem, data);
  }

  public clearKeys(): void {
    this.cachedPrivatePem = null;
    this.cachedPublicJwk = null;
    for (const p of [this.privateKeyPath, this.publicKeyPath, `${this.privateKeyPath}.bak`, `${this.publicKeyPath}.bak`]) {
      if (existsSync(p)) {
        rmSync(p, { force: true });
      }
    }
  }

  // ---- Identity (identity.json + .bak) ----
  public getIdentity(): Record<string, any> | null {
    return readJsonWithBackup<Record<string, any>>(this.identityPath);
  }

  public setIdentity(identity: Record<string, any>): void {
    writeAtomicSecureFile(this.identityPath, JSON.stringify(identity, null, 2), { backup: true });
  }

  public deleteIdentity(): void {
    for (const p of [this.identityPath, `${this.identityPath}.bak`]) {
      if (existsSync(p)) rmSync(p, { force: true });
    }
  }

  // ---- Generic state KV (kv.json + .bak) ----
  private readKvMap(): Record<string, string> {
    return readJsonWithBackup<Record<string, string>>(this.kvPath) || {};
  }

  private assertValidKvKey(key: string): void {
    if (!VALID_KV_KEY.test(key)) {
      throw new Error(`Kunci KV tidak valid: "${key}"`);
    }
  }

  public getKv(key: string): string | null {
    this.assertValidKvKey(key);
    const map = this.readKvMap();
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  }

  public setKv(key: string, value: string): void {
    this.assertValidKvKey(key);
    const map = this.readKvMap();
    map[key] = value;
    writeAtomicSecureFile(this.kvPath, JSON.stringify(map, null, 2), { backup: true });
  }

  public deleteKv(key: string): void {
    this.assertValidKvKey(key);
    const map = this.readKvMap();
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      delete map[key];
      writeAtomicSecureFile(this.kvPath, JSON.stringify(map, null, 2), { backup: true });
    }
  }

  public listKv(): Record<string, string> {
    return this.readKvMap();
  }

  // ---- N1-4: Manifests atomik (manifests/active.json & manifests/active.prev.json) ----
  public getActiveManifest(): Record<string, any> | null {
    return readJsonWithBackup<Record<string, any>>(this.activeManifestPath);
  }

  public getPrevManifest(): Record<string, any> | null {
    return readJsonWithBackup<Record<string, any>>(this.prevManifestPath);
  }

  public setActiveManifest(manifest: Record<string, any>): void {
    const existing = this.getActiveManifest();
    if (existing && existing.version !== manifest.version) {
      writeAtomicSecureFile(this.prevManifestPath, JSON.stringify(existing, null, 2), {
        backup: true
      });
    }
    writeAtomicSecureFile(this.activeManifestPath, JSON.stringify(manifest, null, 2), {
      backup: true
    });
  }

  public setPrevManifest(manifest: Record<string, any>): void {
    writeAtomicSecureFile(this.prevManifestPath, JSON.stringify(manifest, null, 2), {
      backup: true
    });
  }

  public deleteActiveManifest(): void {
    for (const p of [this.activeManifestPath, `${this.activeManifestPath}.bak`]) {
      if (existsSync(p)) rmSync(p, { force: true });
    }
  }

  public deletePrevManifest(): void {
    for (const p of [this.prevManifestPath, `${this.prevManifestPath}.bak`]) {
      if (existsSync(p)) rmSync(p, { force: true });
    }
  }

  public rollbackManifest(): Record<string, any> | null {
    const prev = this.getPrevManifest();
    if (!prev) return null;
    writeAtomicSecureFile(this.activeManifestPath, JSON.stringify(prev, null, 2), {
      backup: true
    });
    return prev;
  }
}
