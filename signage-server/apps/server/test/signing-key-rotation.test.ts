import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey } from 'node:crypto';
import { verifyManifestObject } from '@signage/protocol';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { KeyService } from '../src/keys/service.js';

describe('SK1-7 — Enkripsi Kunci Penandatangan Saat Diam, Rotasi Tumpang-Tindih 30 Hari, & Prosedur Kompromi (SC-19 / SC-20)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('encrypts ES256 private key at rest (AES-256-GCM, 0600) with zero plaintext PEM on disk and reloads with matching wrapping key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-7-key-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const wrappingKey = 'sk1-7-super-strong-wrapping-secret-32-bytes-min';

    const ks1 = new KeyService(dir, wrappingKey);
    const keyFile = join(dir, 'signing-key.json');
    const rawFile = readFileSync(keyFile, 'utf8');

    // Nol plaintext PEM di disk; wajib terenkripsi AES-256-GCM + izin 0600
    expect(rawFile).not.toContain('BEGIN PRIVATE KEY');
    expect(rawFile).not.toContain('BEGIN EC PRIVATE KEY');
    expect(rawFile).toContain('enc:v1:');
    const mode = statSync(keyFile).mode & 0o777;
    expect(mode).toBe(0o600);

    // Muat ulang dengan kunci pembungkus sama -> kid & public key identik
    const ks2 = new KeyService(dir, wrappingKey);
    expect(ks2.getKeyInfo().kid).toBe(ks1.getKeyInfo().kid);
    expect(ks2.getPublicKeyPem()).toBe(ks1.getPublicKeyPem());

    // Kunci pembungkus salah -> menolak muat (fail-closed)
    expect(() => new KeyService(dir, 'wrong-wrapping-key-that-must-fail-decryption')).toThrow();
  });

  it('supports 30-day overlap key rotation (stage -> promote) and emergency compromise rotation via Admin API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-7-api-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 'sk1-7-cookie-secret-minimum-32-chars-long',
      SECRETS_KEY: 'sk1-7-secrets-wrapping-key-32-chars-minimum'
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
    const csrf = loginRes.json().csrf_token;
    const headers = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    const manifestService = (app as any).manifestService;

    // Kunci awal K1
    const { manifest: mInitial } = await manifestService.getManifestForScreen('screen-lobby-01');
    const kid1 = mInitial.sig.kid;
    const k1Jwk = mInitial.keys.find((k: any) => k.kid === kid1)!.jwk;
    const k1Pub = createPublicKey({ key: k1Jwk, format: 'jwk' });
    expect(verifyManifestObject(k1Pub, mInitial)).toBe(true);

    // 1. Stage rotasi tumpang-tindih 30 hari -> manifest masih ditandatangani K1, tetapi manifest.keys mengumumkan K1 + K2
    const stageRes = await app.inject({
      method: 'POST',
      url: '/api/v1/keys/rotate',
      headers,
      payload: { action: 'stage', overlap_days: 30 }
    });
    expect(stageRes.statusCode).toBe(200);
    const kid2 = stageRes.json().staged_kid as string;
    expect(kid2).toBeTruthy();
    expect(kid2).not.toBe(kid1);

    const { manifest: mStaged } = await manifestService.getManifestForScreen('screen-lobby-01');
    expect(mStaged.sig.kid).toBe(kid1);
    expect(verifyManifestObject(k1Pub, mStaged)).toBe(true);
    expect(mStaged.keys.map((k: any) => k.kid)).toContain(kid1);
    expect(mStaged.keys.map((k: any) => k.kid)).toContain(kid2);

    // 2. Promote -> K2 menjadi penandatangan aktif (node yang sudah mem-pin K2 lewat mStaged dapat langsung memverifikasi)
    const k2Jwk = mStaged.keys.find((k: any) => k.kid === kid2)!.jwk;
    const k2Pub = createPublicKey({ key: k2Jwk, format: 'jwk' });

    const promoteRes = await app.inject({
      method: 'POST',
      url: '/api/v1/keys/rotate',
      headers,
      payload: { action: 'promote' }
    });
    expect(promoteRes.statusCode).toBe(200);

    const { manifest: mPromoted } = await manifestService.getManifestForScreen('screen-lobby-01');
    expect(mPromoted.sig.kid).toBe(kid2);
    expect(verifyManifestObject(k2Pub, mPromoted)).toBe(true);

    // 3. Prosedur kompromi (SC-20): cabut seluruh kunci lama & terbitkan kunci segar K3
    const compRes = await app.inject({
      method: 'POST',
      url: '/api/v1/keys/rotate',
      headers,
      payload: { action: 'compromise' }
    });
    expect(compRes.statusCode).toBe(200);
    const kid3 = compRes.json().active_kid as string;
    expect(kid3).not.toBe(kid1);
    expect(kid3).not.toBe(kid2);

    const { manifest: mCompromised } = await manifestService.getManifestForScreen('screen-lobby-01');
    expect(mCompromised.sig.kid).toBe(kid3);
    expect(mCompromised.keys.map((k: any) => k.kid)).toEqual([kid3]);

    // GET /api/v1/keys tidak pernah membocorkan kunci privat
    const listRes = await app.inject({ method: 'GET', url: '/api/v1/keys', headers });
    expect(listRes.statusCode).toBe(200);
    expect(JSON.stringify(listRes.json())).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(listRes.json())).not.toContain('enc_private');
  });

  it('migrates signing-key.json transparently from default dev COOKIE_SECRET to a strong production secret while keeping custom-key mismatches fail-closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-7-migrate-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const devDefaultSecret = 'digital-signage-super-secure-cookie-secret-32-chars-min';
    const prodStrongSecret = 'prod-strong-random-cookie-secret-9f8e7d6c5b4a3210';

    // 1. Awal dibuat dengan COOKIE_SECRET bawaan dev
    const ksDev = new KeyService(dir, devDefaultSecret);
    const originalKid = ksDev.getKeyInfo().kid;
    const originalPub = ksDev.getPublicKeyPem();

    // 2. Saat user mengganti ke COOKIE_SECRET/SECRETS_KEY produksi kuat -> otomatis re-encrypt tanpa kehilangan kunci
    const ksProd = new KeyService(dir, prodStrongSecret);
    expect(ksProd.getKeyInfo().kid).toBe(originalKid);
    expect(ksProd.getPublicKeyPem()).toBe(originalPub);

    // 3. Setelah dimigrasi ke kunci kuat, kunci dev lama & kunci kustom lain WAJIB ditolak (fail-closed)
    expect(() => new KeyService(dir, devDefaultSecret)).toThrow(/Gagal mendekripsi/);
    expect(() => new KeyService(dir, 'another-different-custom-production-secret-32-bytes')).toThrow(/Gagal mendekripsi/);
  });
});
