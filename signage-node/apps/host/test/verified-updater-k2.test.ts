import { describe, it, expect, afterEach } from 'vitest';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../../../signage-server/apps/server/src/config/index.js';
import { signReleaseMetadata } from '../../../../signage-server/apps/server/src/updates/service.js';
import { HostEventQueue } from '../src/event-queue.js';
import {
  LinuxReleaseUpdater,
  computeNextUpdateCheckMs,
  isWithinMaintenanceWindow,
  verifyMinisignEd25519
} from '../src/updater.js';

describe('SN2-1 — Updater Terverifikasi (ND-17, SEC-T42, Minisign/Ed25519 Kunci Tertanam, min_version & Jendela Pemeliharaan)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeNodeInstall(initialVersion: string, embeddedPubPem: string) {
    const root = mkdtempSync(join(tmpdir(), 'signage-sn2-1-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const installRoot = join(root, 'opt-signage');
    const stateDir = join(root, 'var-lib-signage');
    const releasesDir = join(installRoot, 'releases');
    mkdirSync(join(releasesDir, initialVersion), { recursive: true });
    writeFileSync(join(releasesDir, initialVersion, 'version.txt'), initialVersion);
    symlinkSync(join(releasesDir, initialVersion), join(installRoot, 'current'));

    const eventQueue = new HostEventQueue(stateDir);
    const updater = new LinuxReleaseUpdater({
      installRoot,
      stateDir,
      releasePublicKeyPem: embeddedPubPem,
      eventQueue,
      maxBootFailures: 3
    });
    return { root, installRoot, stateDir, releasesDir, eventQueue, updater };
  }

  it('SEC-T42 end-to-end against SK2-1 signage-server: enforces embedded key, min_version, maintenance window, and signed rollback', async () => {
    const serverDir = mkdtempSync(join(tmpdir(), 'signage-sn2-1-srv-'));
    cleanups.push(() => rmSync(serverDir, { recursive: true, force: true }));

    // Kunci rilis luring (hanya kunci publik yang ditanam di node & dikonfigurasi di server)
    const trustedKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const rogueKeys = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: serverDir,
      COOKIE_SECRET: 'sn2-1-cookie-secret-minimum-32-chars-long',
      RELEASE_SIGNING_PUBLIC_KEY: trustedKeys.publicKey
    });
    const app = buildApp(config);
    await app.ready();
    const serverUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
      (app.server as any)?.closeAllConnections?.();
      await app.close();
    });

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: config.ADMIN_INITIAL_PASSWORD }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;
    const adminHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    // Terbitkan rilis 2.1.0 dengan min_version 1.5.0 bertanda tangan luring
    const bytes210 = Buffer.from('VERIFIED-TARBALL-2.1.0');
    const sha210 = createHash('sha256').update(bytes210).digest('hex');
    const filename210 = 'signage-node-2.1.0-linux-arm64.tar.gz';
    const pubDate = '2026-12-09T03:00:00.000Z';
    const sig210 = signReleaseMetadata(trustedKeys.privateKey, {
      platform: 'linux-arm64',
      channel: 'stable',
      version: '2.1.0',
      min_version: '1.5.0',
      pub_date: pubDate,
      notes: 'Rilis terverifikasi 2.1.0',
      url: `/updates/binaries/${filename210}`,
      sha256: sha210,
      size: bytes210.length,
      filename: filename210
    });

    const pubRes = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: {
        platform: 'linux-arm64',
        channel: 'stable',
        version: '2.1.0',
        min_version: '1.5.0',
        pub_date: pubDate,
        notes: 'Rilis terverifikasi 2.1.0',
        filename: filename210,
        artifact_base64: bytes210.toString('base64'),
        signature: sig210
      }
    });
    expect(pubRes.statusCode).toBe(201);

    const feedUrl = `${serverUrl}/updates/linux-arm64/latest?channel=stable`;

    // 1. Node versi 1.2.0 (< min_version 1.5.0) menolak pembaruan
    const oldNode = makeNodeInstall('1.2.0', trustedKeys.publicKey);
    const oldRes = await oldNode.updater.checkAndApplyFromFeed({
      feedUrl,
      baseUrl: serverUrl,
      fetchImpl: (u) => fetch(u)
    });
    expect(oldRes.status).toBe('rejected');
    expect(oldRes.reason).toMatch(/min_version/i);
    expect(oldNode.updater.getActiveVersionFromSymlink()).toBe('1.2.0');

    // 2. Node dengan kunci tertanam berbeda (simulasi server terkompromi) menolak tanda tangan (SEC-T42)
    const rogueNode = makeNodeInstall('1.6.0', rogueKeys.publicKey);
    const rogueRes = await rogueNode.updater.checkAndApplyFromFeed({
      feedUrl,
      baseUrl: serverUrl,
      fetchImpl: (u) => fetch(u)
    });
    expect(rogueRes.status).toBe('rejected');
    expect(rogueRes.reason).toMatch(/signature/i);
    expect(rogueNode.updater.getActiveVersionFromSymlink()).toBe('1.6.0');

    // 3. Node versi 1.6.0 di LUAR jendela pemeliharaan (jam 14:00, jendela 02:00-04:00) menunda update
    const goodNode = makeNodeInstall('1.6.0', trustedKeys.publicKey);
    const daytimeMs = Date.parse('2026-12-09T14:00:00Z');
    const deferredRes = await goodNode.updater.checkAndApplyFromFeed({
      feedUrl,
      baseUrl: serverUrl,
      fetchImpl: (u) => fetch(u),
      maintenanceWindow: { start: '02:00', end: '04:00', tz: 'UTC' },
      nowMs: daytimeMs
    });
    expect(deferredRes.status).toBe('deferred');
    expect(goodNode.updater.getActiveVersionFromSymlink()).toBe('1.6.0');

    // 4. Node versi 1.6.0 di DALAM jendela pemeliharaan (jam 02:30) memasang atomik 2.1.0
    const nightMs = Date.parse('2026-12-09T02:30:00Z');
    const appliedRes = await goodNode.updater.checkAndApplyFromFeed({
      feedUrl,
      baseUrl: serverUrl,
      fetchImpl: (u) => fetch(u),
      maintenanceWindow: { start: '02:00', end: '04:00', tz: 'UTC' },
      nowMs: nightMs
    });
    expect(appliedRes.status).toBe('applied');
    expect(appliedRes.version).toBe('2.1.0');
    expect(readlinkSync(join(goodNode.installRoot, 'current'))).toBe(join(goodNode.releasesDir, '2.1.0'));

    // 5. Rollback bertanda tangan (2.1.0 -> 1.6.0 dengan rollback: true) diizinkan
    const bytes160 = Buffer.from('VERIFIED-ROLLBACK-1.6.0');
    const sha160 = createHash('sha256').update(bytes160).digest('hex');
    const rbSig = signReleaseMetadata(trustedKeys.privateKey, {
      platform: 'linux-arm64',
      channel: 'stable',
      version: '1.6.0',
      rollback: true,
      pub_date: '2026-12-09T04:00:00.000Z',
      notes: 'Signed emergency rollback',
      url: '/updates/binaries/signage-node-1.6.0.tar.gz',
      sha256: sha160,
      size: bytes160.length,
      filename: 'signage-node-1.6.0.tar.gz'
    });
    const rbState = goodNode.updater.applyRelease(
      {
        platform: 'linux-arm64',
        channel: 'stable',
        version: '1.6.0',
        rollback: true,
        pub_date: '2026-12-09T04:00:00.000Z',
        notes: 'Signed emergency rollback',
        url: '/updates/binaries/signage-node-1.6.0.tar.gz',
        sha256: sha160,
        size: bytes160.length,
        filename: 'signage-node-1.6.0.tar.gz',
        signature: rbSig,
        sig_alg: 'Ed25519'
      },
      bytes160
    );
    expect(rbState.currentVersion).toBe('1.6.0');
  });

  it('ND-17: verifies 6-hour jitter interval, maintenance window logic, and minisign Ed25519 format', () => {
    const sixHoursMs = 6 * 3600 * 1000;
    expect(computeNextUpdateCheckMs(() => 0)).toBe(Math.round(sixHoursMs * 0.9));
    expect(computeNextUpdateCheckMs(() => 0.5)).toBe(sixHoursMs);
    expect(computeNextUpdateCheckMs(() => 1)).toBe(Math.round(sixHoursMs * 1.1));

    expect(isWithinMaintenanceWindow({ start: '02:00', end: '04:00', tz: 'UTC' }, Date.parse('2026-12-09T03:15:00Z'))).toBe(true);
    expect(isWithinMaintenanceWindow({ start: '02:00', end: '04:00', tz: 'UTC' }, Date.parse('2026-12-09T12:00:00Z'))).toBe(false);
    // Jendela lintas tengah malam (23:00 - 03:00)
    expect(isWithinMaintenanceWindow({ start: '23:00', end: '03:00', tz: 'UTC' }, Date.parse('2026-12-09T01:00:00Z'))).toBe(true);

    // Uji format minisign Ed25519 (2 byte alg 'Ed' + 8 byte keyId + 32 byte raw pubkey; sig = 2 byte 'Ed' + 8 byte keyId + 64 byte sig)
    const pair = generateKeyPairSync('ed25519');
    const spkiDer = pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    const rawPub32 = spkiDer.subarray(spkiDer.length - 32);
    const keyId = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const minisignPubB64 = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, rawPub32]).toString('base64');

    const msg = Buffer.from('minisign-artifact-bytes');
    const rawSig64 = cryptoSign(null, msg, pair.privateKey);
    const minisignSigB64 = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, rawSig64]).toString('base64');

    const minisignPubText = `untrusted comment: signage release pubkey\n${minisignPubB64}\n`;
    const minisignSigText = `untrusted comment: signature from offline key\n${minisignSigB64}\ntrusted comment: timestamp:1700000000\n`;

    expect(verifyMinisignEd25519(minisignPubText, msg, minisignSigText)).toBe(true);
    expect(verifyMinisignEd25519(minisignPubText, Buffer.from('tampered'), minisignSigText)).toBe(false);
  });
});
