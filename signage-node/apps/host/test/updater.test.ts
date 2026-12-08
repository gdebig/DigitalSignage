import { describe, it, expect, afterEach } from 'vitest';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalizeJson } from '../../../packages/protocol/src/index.js';
import { HostEventQueue } from '../src/event-queue.js';
import { LinuxReleaseUpdater, type SignedReleaseBundle } from '../src/updater.js';

function signBundle(
  privateKeyPem: string,
  meta: Omit<SignedReleaseBundle, 'signature' | 'sig_alg'>
): SignedReleaseBundle {
  const payload = canonicalizeJson({
    platform: meta.platform,
    channel: meta.channel,
    version: meta.version,
    pub_date: meta.pub_date,
    notes: meta.notes,
    url: meta.url,
    sha256: meta.sha256,
    size: meta.size,
    filename: meta.filename
  });
  const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), privateKeyPem).toString('base64url');
  return {
    ...meta,
    signature: sig,
    sig_alg: 'Ed25519'
  };
}

describe('N2-2 — Update Atomik Linux (releases/<ver> + symlink current) & Rollback 3× Gagal Start', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  function makeEnv() {
    const root = mkdtempSync(join(tmpdir(), 'signage-n2-2-'));
    tempDirs.push(root);
    const installRoot = join(root, 'opt-signage');
    const stateDir = join(root, 'var-lib-signage');
    const releasesDir = join(installRoot, 'releases');
    mkdirSync(join(releasesDir, '1.0.0'), { recursive: true });
    writeFileSync(join(releasesDir, '1.0.0', 'version.txt'), '1.0.0');
    symlinkSync(join(releasesDir, '1.0.0'), join(installRoot, 'current'));

    const keys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const eventQueue = new HostEventQueue(stateDir);
    const updater = new LinuxReleaseUpdater({
      installRoot,
      stateDir,
      releasePublicKeyPem: keys.publicKey,
      eventQueue,
      maxBootFailures: 3
    });
    return { root, installRoot, stateDir, releasesDir, keys, eventQueue, updater };
  }

  it('rejects tampered Ed25519 signature, SHA-256 mismatch, and version downgrade without altering current symlink', () => {
    const { installRoot, releasesDir, keys, updater } = makeEnv();
    const bytes = Buffer.from('RELEASE-1.1.0-ARCHIVE-CONTENT');
    const sha = createHash('sha256').update(bytes).digest('hex');

    const validBundle = signBundle(keys.privateKey, {
      platform: 'linux-arm64',
      channel: 'stable',
      version: '1.1.0',
      pub_date: '2026-12-08T12:00:00Z',
      notes: 'Update 1.1.0',
      url: 'https://cms.local/release/1.1.0.tar.gz',
      sha256: sha,
      size: bytes.length,
      filename: 'signage-node-1.1.0.tar.gz'
    });

    // 1. Tanda tangan rusak 1 karakter -> ditolak
    const tamperedSig: SignedReleaseBundle = {
      ...validBundle,
      signature: (validBundle.signature[0] === 'A' ? 'B' : 'A') + validBundle.signature.slice(1)
    };
    expect(() => updater.applyRelease(tamperedSig, bytes)).toThrow(/signature/i);

    // 2. SHA-256 artefak tidak cocok -> ditolak
    expect(() => updater.applyRelease(validBundle, Buffer.from('CORRUPTED-BYTES'))).toThrow(/sha-?256/i);

    // 3. Downgrade versi 0.9.0 -> ditolak
    const downgradeBytes = Buffer.from('OLD-0.9.0');
    const downgradeBundle = signBundle(keys.privateKey, {
      platform: 'linux-arm64',
      channel: 'stable',
      version: '0.9.0',
      pub_date: '2026-12-08T12:00:00Z',
      notes: 'Old',
      url: 'https://cms.local/release/0.9.0.tar.gz',
      sha256: createHash('sha256').update(downgradeBytes).digest('hex'),
      size: downgradeBytes.length,
      filename: 'signage-node-0.9.0.tar.gz'
    });
    expect(() => updater.applyRelease(downgradeBundle, downgradeBytes)).toThrow(/downgrade/i);

    // Symlink current tetap utuh di 1.0.0
    expect(readlinkSync(join(installRoot, 'current'))).toBe(join(releasesDir, '1.0.0'));
  });

  it('installs atomically into releases/<ver> + swaps current symlink, then auto-rolls back after 3 start failures and records update_rollback event', () => {
    const { installRoot, releasesDir, keys, eventQueue, updater } = makeEnv();
    const bytes = Buffer.from('RELEASE-1.2.0-ARCHIVE-CONTENT');
    const sha = createHash('sha256').update(bytes).digest('hex');

    const bundle = signBundle(keys.privateKey, {
      platform: 'linux-arm64',
      channel: 'stable',
      version: '1.2.0',
      pub_date: '2026-12-08T12:00:00Z',
      notes: 'Update 1.2.0',
      url: 'https://cms.local/release/1.2.0.tar.gz',
      sha256: sha,
      size: bytes.length,
      filename: 'signage-node-1.2.0.tar.gz'
    });

    const applied = updater.applyRelease(bundle, bytes);
    expect(applied.currentVersion).toBe('1.2.0');
    expect(applied.previousVersion).toBe('1.0.0');
    expect(applied.pendingVerification).toBe(true);
    expect(existsSync(join(releasesDir, '1.2.0', 'artifact.bin'))).toBe(true);
    expect(readFileSync(join(releasesDir, '1.2.0', 'version.txt'), 'utf8')).toBe('1.2.0');
    expect(readlinkSync(join(installRoot, 'current'))).toBe(join(releasesDir, '1.2.0'));

    // 2 kegagalan start pertama -> belum rollback
    const b1 = updater.recordBootAttempt();
    expect(b1.rolledBack).toBe(false);
    expect(b1.bootFailures).toBe(1);
    const b2 = updater.recordBootAttempt();
    expect(b2.rolledBack).toBe(false);
    expect(b2.bootFailures).toBe(2);
    expect(readlinkSync(join(installRoot, 'current'))).toBe(join(releasesDir, '1.2.0'));

    // Kegagalan start ke-3 -> rollback atomik ke 1.0.0 + event update_rollback tercatat di HostEventQueue
    const b3 = updater.recordBootAttempt();
    expect(b3.rolledBack).toBe(true);
    expect(b3.rolledBackTo).toBe('1.0.0');
    expect(readlinkSync(join(installRoot, 'current'))).toBe(join(releasesDir, '1.0.0'));

    const queuedEvents = eventQueue.list();
    const rollbackEv = queuedEvents.find((e) => e.payload.kind === 'update_rollback');
    expect(rollbackEv).toBeDefined();
    expect(rollbackEv!.payload.detail.from_version).toBe('1.2.0');
    expect(rollbackEv!.payload.detail.to_version).toBe('1.0.0');
    expect(rollbackEv!.payload.detail.failures).toBe(3);
  });

  it('confirms healthy release with markBootHealthy() so subsequent restarts do not roll back', () => {
    const { installRoot, releasesDir, keys, updater } = makeEnv();
    const bytes = Buffer.from('RELEASE-1.3.0-GOOD');
    const bundle = signBundle(keys.privateKey, {
      platform: 'linux-arm64',
      channel: 'stable',
      version: '1.3.0',
      pub_date: '2026-12-08T12:00:00Z',
      notes: 'Good release',
      url: 'https://cms.local/release/1.3.0.tar.gz',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      filename: 'signage-node-1.3.0.tar.gz'
    });

    updater.applyRelease(bundle, bytes);
    updater.recordBootAttempt(); // boot 1
    updater.markBootHealthy(); // host & renderer sehat -> konfirmasi

    // Restart normal berikutnya tidak menaikkan failure count dan tidak rollback
    for (let i = 0; i < 5; i++) {
      const r = updater.recordBootAttempt();
      expect(r.rolledBack).toBe(false);
    }
    expect(readlinkSync(join(installRoot, 'current'))).toBe(join(releasesDir, '1.3.0'));
  });
});
