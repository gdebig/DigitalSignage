import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { verifyReleaseSignature } from '../src/updates/service.js';

const SERVER_ROOT = resolve(import.meta.dirname, '../../..');

describe('SK2-1 — Umpan Update Bertanda Tangan Luring (SV-18, public-key-only server, min_version & channel)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('signs release bundle offline via scripts/sign-release.mjs and serves it from a server holding ONLY RELEASE_SIGNING_PUBLIC_KEY', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'signage-sk2-1-'));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const keysDir = join(workDir, 'offline-keys');
    const serverDir = join(workDir, 'server-data');
    const scriptPath = resolve(SERVER_ROOT, 'scripts/sign-release.mjs');

    // 1. Buat pasangan kunci rilis Ed25519 LURING
    execFileSync(process.execPath, [scriptPath, '--keygen', '--out-dir', keysDir], {
      encoding: 'utf8'
    });
    const privPath = join(keysDir, 'release-private.pem');
    const pubPath = join(keysDir, 'release-public.pem');
    expect(statSync(privPath).mode & 0o777).toBe(0o600);
    const pubPem = readFileSync(pubPath, 'utf8');

    // 2. Tandatangani artefak rilis secara luring dengan min_version & channel
    const artifactPath = join(workDir, 'signage-node-2.1.0-linux-arm64.tar.gz');
    const artifactBytes = Buffer.from('OFFLINE-SIGNED-RELEASE-2.1.0-TARBALL-DATA');
    writeFileSync(artifactPath, artifactBytes);
    const expectedSha = createHash('sha256').update(artifactBytes).digest('hex');

    const bundleJson = execFileSync(
      process.execPath,
      [
        scriptPath,
        '--key',
        privPath,
        '--artifact',
        artifactPath,
        '--platform',
        'linux-arm64',
        '--channel',
        'stable',
        '--version',
        '2.1.0',
        '--min-version',
        '1.5.0',
        '--notes',
        'Rilis K2 bertanda tangan luring'
      ],
      { encoding: 'utf8' }
    );
    const bundle = JSON.parse(bundleJson);
    expect(bundle.version).toBe('2.1.0');
    expect(bundle.min_version).toBe('1.5.0');
    expect(bundle.channel).toBe('stable');
    expect(bundle.signature).toBeTruthy();

    // 3. Boot server HANYA dengan kunci publik rilis (TANPA kunci privat RELEASE_SIGNING_KEY!)
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: serverDir,
      COOKIE_SECRET: 'sk2-1-cookie-secret-minimum-32-chars-long',
      RELEASE_SIGNING_PUBLIC_KEY: pubPem
    });
    expect(config.RELEASE_SIGNING_KEY).toBeUndefined();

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

    // 4a. Unggah tanpa tanda tangan luring wajib ditolak (400 missing_release_signature)
    const { signature: _omit, ...unsignedBundle } = bundle;
    const unsignedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: unsignedBundle
    });
    expect(unsignedRes.statusCode).toBe(400);
    expect(unsignedRes.json().code).toBe('missing_release_signature');

    // 4b. Ubah min_version 1 karakter -> tanda tangan luring ditolak (400 invalid_release_signature)
    const tamperedRes = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: { ...bundle, min_version: '1.0.0' }
    });
    expect(tamperedRes.statusCode).toBe(400);
    expect(tamperedRes.json().code).toBe('invalid_release_signature');

    // 4c. Unggah bundle luring asli -> 201 Created
    const publishRes = await app.inject({
      method: 'POST',
      url: '/api/v1/releases',
      headers: adminHeaders,
      payload: bundle
    });
    expect(publishRes.statusCode).toBe(201);
    const created = publishRes.json();
    expect(created.min_version).toBe('1.5.0');
    expect(created.sha256).toBe(expectedSha);

    // 5. GET /updates/linux-arm64/latest?channel=stable -> 200 dengan min_version & signature valid
    const latestRes = await app.inject({
      method: 'GET',
      url: '/updates/linux-arm64/latest?channel=stable'
    });
    expect(latestRes.statusCode).toBe(200);
    const latest = latestRes.json();
    expect(latest.version).toBe('2.1.0');
    expect(latest.min_version).toBe('1.5.0');
    expect(latest.channel).toBe('stable');
    expect(verifyReleaseSignature(pubPem, latest)).toBe(true);

    // 6. Unduh artefak biner & cek SHA-256
    const binRes = await app.inject({ method: 'GET', url: latest.url });
    expect(binRes.statusCode).toBe(200);
    expect(createHash('sha256').update(binRes.rawPayload).digest('hex')).toBe(expectedSha);
  });
});
