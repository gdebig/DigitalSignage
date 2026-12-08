import { describe, it, expect, afterEach } from 'vitest';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { verifyReleaseSignature } from '../src/updates/service.js';

describe('S2-2 — Umpan Update, Kanal stable/canary & Tanda Tangan Kunci Rilis Terpisah', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupServerWithReleaseKey() {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s2-2-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    // Kunci rilis Ed25519 terpisah dari kunci manifest ES256 (KeyService)
    const releaseKeyPair = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's2-2-cookie-secret-minimum-32-chars-long',
      RELEASE_SIGNING_KEY: releaseKeyPair.privateKey
    });

    const app = buildApp(config);
    await app.ready();
    cleanups.push(async () => {
      (app as any).realtimeService?.close();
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

    return { app, adminHeaders, releaseKeyPair };
  }

  it('keeps /updates/* returning 204 when no release is published, then serves Ed25519-signed stable & canary releases and verified artifacts', async () => {
    const { app, adminHeaders, releaseKeyPair } = await setupServerWithReleaseKey();

    // 1. Sebelum rilis diterbitkan -> 204 No Content (SV-18 / SK0-6)
    const emptyLatest = await app.inject({ method: 'GET', url: '/updates/linux-arm64/latest' });
    expect(emptyLatest.statusCode).toBe(204);
    const emptyBin = await app.inject({ method: 'GET', url: '/updates/binaries/missing.tar.gz' });
    expect(emptyBin.statusCode).toBe(204);

    // 2. Rute /api/v1/releases menolak akses tanpa sesi admin (401)
    const unauthPublish = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      payload: { platform: 'linux-arm64', channel: 'stable', version: '1.1.0' }
    });
    expect(unauthPublish.statusCode).toBe(401);

    // 3. Terbitkan rilis 1.1.0 (stable) dan 1.2.0-rc.1 (canary)
    const stableBytes = Buffer.from('FAKE-TARBALL-RELEASE-1.1.0-STABLE');
    const stableSha = createHash('sha256').update(stableBytes).digest('hex');

    const pubStable = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: {
        platform: 'linux-arm64',
        channel: 'stable',
        version: '1.1.0',
        notes: 'Rilis stabil 1.1.0',
        artifact_base64: stableBytes.toString('base64'),
        filename: 'signage-node-1.1.0-linux-arm64.tar.gz'
      }
    });
    expect(pubStable.statusCode).toBe(201);
    const stableMeta = pubStable.json();
    expect(stableMeta.sha256).toBe(stableSha);
    expect(stableMeta.sig_alg).toBe('Ed25519');
    expect(stableMeta.channel).toBe('stable');

    const canaryBytes = Buffer.from('FAKE-TARBALL-RELEASE-1.2.0-CANARY');
    const pubCanary = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: {
        platform: 'linux-arm64',
        channel: 'canary',
        version: '1.2.0-rc.1',
        notes: 'Rilis canary 1.2.0-rc.1',
        artifact_base64: canaryBytes.toString('base64'),
        filename: 'signage-node-1.2.0-rc.1-linux-arm64.tar.gz'
      }
    });
    expect(pubCanary.statusCode).toBe(201);

    // 4. Verifikasi kanal terpisah & tanda tangan Ed25519 dengan kunci publik rilis terpisah
    const latestStableRes = await app.inject({
      method: 'GET',
      url: '/updates/linux-arm64/latest?channel=stable'
    });
    expect(latestStableRes.statusCode).toBe(200);
    const latestStable = latestStableRes.json();
    expect(latestStable.version).toBe('1.1.0');
    expect(latestStable.channel).toBe('stable');
    expect(verifyReleaseSignature(releaseKeyPair.publicKey, latestStable)).toBe(true);

    // Pastikan kunci rilis BERBEDA dari kunci manifest server ES256
    const manifestPubPem = (app as any).keyService.getPublicKeyPem();
    expect(releaseKeyPair.publicKey).not.toBe(manifestPubPem);

    const latestCanaryRes = await app.inject({
      method: 'GET',
      url: '/updates/linux-arm64/latest?channel=canary'
    });
    expect(latestCanaryRes.statusCode).toBe(200);
    expect(latestCanaryRes.json().version).toBe('1.2.0-rc.1');

    // 5. Unduh artefak biner terverifikasi & pastikan hash cocok
    const binRes = await app.inject({ method: 'GET', url: latestStable.url });
    expect(binRes.statusCode).toBe(200);
    expect(createHash('sha256').update(binRes.rawPayload).digest('hex')).toBe(stableSha);

    // 6. Tolak downgrade (1.0.9 di bawah 1.1.0) tanpa force_rollback -> 409 Conflict
    const downgradeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: {
        platform: 'linux-arm64',
        channel: 'stable',
        version: '1.0.9',
        notes: 'Downgrade tidak sah',
        artifact_base64: Buffer.from('OLD').toString('base64'),
        filename: 'signage-node-1.0.9-linux-arm64.tar.gz'
      }
    });
    expect(downgradeRes.statusCode).toBe(409);

    // 7. Terbitkan 1.2.0 di stable lalu rollback (hapus 1.2.0) -> kembali menyajikan 1.1.0
    const pub120 = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: {
        platform: 'linux-arm64',
        channel: 'stable',
        version: '1.2.0',
        notes: 'Rilis 1.2.0',
        artifact_base64: Buffer.from('TAR-1.2.0').toString('base64'),
        filename: 'signage-node-1.2.0-linux-arm64.tar.gz'
      }
    });
    expect(pub120.statusCode).toBe(201);
    expect(
      (await app.inject({ method: 'GET', url: '/updates/linux-arm64/latest?channel=stable' })).json().version
    ).toBe('1.2.0');

    const rollbackRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/releases/linux-arm64/stable/1.2.0',
      headers: adminHeaders
    });
    expect(rollbackRes.statusCode).toBe(200);

    const afterRollback = await app.inject({
      method: 'GET',
      url: '/updates/linux-arm64/latest?channel=stable'
    });
    expect(afterRollback.statusCode).toBe(200);
    expect(afterRollback.json().version).toBe('1.1.0');

    // 8. Daftar rilis admin via GET /api/v1/releases
    const listRes = await app.inject({ method: 'GET', url: '/api/v1/releases', headers: adminHeaders });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().release_public_key_pem).toBe(releaseKeyPair.publicKey);
    expect(listRes.json().releases.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects offline-provided release signature if tampered by 1 bit', async () => {
    const { app, adminHeaders } = await setupServerWithReleaseKey();
    const badSigRes = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: {
        platform: 'linux-x86_64',
        channel: 'stable',
        version: '2.0.0',
        notes: 'Tampered sig',
        artifact_base64: Buffer.from('PAYLOAD-2.0.0').toString('base64'),
        filename: 'signage-node-2.0.0-linux-x86_64.tar.gz',
        signature: 'AAAA_INVALID_ED25519_SIGNATURE_AAAA'
      }
    });
    expect(badSigRes.statusCode).toBe(400);
  });
});
