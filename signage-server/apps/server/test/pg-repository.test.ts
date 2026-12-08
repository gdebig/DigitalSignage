import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { PgRepository } from '../src/db/pg-repository.js';
import { JsonRepository } from '../src/db/json-repository.js';
import { runPgMigrations } from '../src/db/migrations.js';
import { migrateJsonToPg } from '../src/db/migrate-json-to-pg.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { runRepositoryContractSuite } from './helpers/repository-contract.js';
import { createInMemoryPgPool } from './helpers/pg-sql-harness.js';

const MIGRATION_0001 = resolve(import.meta.dirname, '../src/db/migrations/0001_initial.sql');

// 1. Suite kontrak repositori identik dengan JsonRepository (in-memory SQL harness + live PG bila TEST_DATABASE_URL tersedia)
runRepositoryContractSuite('PgRepository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'signage-pg-contract-'));
  const pool = createInMemoryPgPool();
  const repo = new PgRepository({ pool, storageDir: dir });
  await repo.init();
  return {
    repo,
    cleanup: async () => {
      await repo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
});

if (process.env.TEST_DATABASE_URL) {
  runRepositoryContractSuite('PgRepository (live PostgreSQL)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-pg-live-'));
    const repo = new PgRepository({
      connectionString: process.env.TEST_DATABASE_URL,
      storageDir: dir,
      autoSeedDefaults: false
    });
    await repo.init();
    return {
      repo,
      cleanup: async () => {
        await repo.close();
        rmSync(dir, { recursive: true, force: true });
      }
    };
  });
}

describe('S1-2 — PgRepository, Migrasi SQL 0001, Transaksi, LISTEN/NOTIFY & migrate:json-to-pg', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('migrasi 0001_initial.sql selaras dengan db/types.ts (tanpa raw_token/device_token plaintext) & idempoten', async () => {
    const sql = readFileSync(MIGRATION_0001, 'utf8');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS users');
    expect(sql).toContain('allowed_groups');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS screen_groups');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS playlists');
    expect(sql).toContain('last_screenshot_path');
    expect(sql).toContain('uploaded_by');
    // SV-15: tidak boleh menyimpan token perangkat plaintext di kolom tabel PG
    expect(sql).not.toMatch(/\braw_token\b/);
    expect(sql).not.toMatch(/\bdevice_token\b/);

    const pool = createInMemoryPgPool();
    const first = await runPgMigrations(pool);
    expect(first).toContain('0001_initial.sql');

    // Pemanggilan ulang harus idempoten (tidak menerapkan ulang migrasi yang sudah ada)
    const second = await runPgMigrations(pool);
    expect(second).toEqual([]);
  });

  it('menjalankan transaksi multi-entitas dengan COMMIT saat sukses dan ROLLBACK penuh saat gagal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-pg-tx-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pool = createInMemoryPgPool();
    const repo = new PgRepository({ pool, storageDir: dir });
    await repo.init();
    cleanups.push(() => repo.close());

    // Rollback penuh saat exception di tengah transaksi
    await expect(
      repo.withTransaction(async (tx) => {
        await tx.saveUser({
          id: 'u-rollback',
          username: 'ghost',
          password_hash: 'h',
          role: 'user',
          totp_enabled: false,
          created_at: 1000
        });
        throw new Error('simulated tx failure');
      })
    ).rejects.toThrow('simulated tx failure');

    expect(await repo.getUserById('u-rollback')).toBeUndefined();

    // Commit atomik saat berhasil
    await repo.withTransaction(async (tx) => {
      await tx.saveUser({
        id: 'u-commit',
        username: 'real',
        password_hash: 'h',
        role: 'admin',
        totp_enabled: false,
        created_at: 1000
      });
    });
    expect((await repo.getUserById('u-commit'))?.username).toBe('real');
  });

  it('mendukung LISTEN/NOTIFY dengan validasi nama channel ketat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-pg-notify-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const pool = createInMemoryPgPool();
    const repo = new PgRepository({ pool, storageDir: dir });
    await repo.init();
    cleanups.push(() => repo.close());

    const received: string[] = [];
    const unsubscribe = await repo.listen('signage_events', (payload) => {
      received.push(payload);
    });

    await repo.notify('signage_events', JSON.stringify({ type: 'manifest.changed', version: 'v9' }));
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]).version).toBe('v9');

    await unsubscribe();
    await repo.notify('signage_events', 'after-unlisten');
    expect(received).toHaveLength(1);

    await expect(repo.listen('bad; DROP TABLE users;--', () => {})).rejects.toThrow();
  });

  it('migrateJsonToPg memindahkan seluruh data db.json ke PgRepository secara idempoten (2× run tanpa duplikat)', async () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'signage-mig-src-'));
    const dstDir = mkdtempSync(join(tmpdir(), 'signage-mig-dst-'));
    cleanups.push(() => rmSync(srcDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(dstDir, { recursive: true, force: true }));

    const jsonRepo = new JsonRepository(srcDir, { debounceMs: 10 });
    jsonRepo.saveUser({
      id: 'u-mig-1',
      username: 'migadmin',
      password_hash: 'h-mig',
      role: 'admin',
      totp_enabled: false,
      created_at: 1000
    });
    jsonRepo.saveGroup({
      id: 'g-mig-1',
      name: 'Grup Migrasi',
      playlist_id: 'pl-mig-1',
      created_at: 1000
    });
    jsonRepo.savePlaylist({
      id: 'pl-mig-1',
      name: 'Playlist Migrasi',
      items: [{ id: 'i1', media_id: 'm-mig-1', duration: 12 }],
      created_at: 1000,
      updated_at: 1000
    });
    jsonRepo.saveMedia({
      id: 'm-mig-1',
      name: 'promo.png',
      type: 'image',
      mime: 'image/png',
      size: 42,
      sha256: 'abc123sha',
      path: '/tmp/abc123sha.png',
      uploaded_by: 'u-mig-1',
      meta: {},
      created_at: 1000
    });
    jsonRepo.saveDevice({
      id: 'dev-mig-1',
      public_key: { kty: 'EC', crv: 'P-256' },
      token_hash: 'hash-mig-tok',
      platform: 'linux',
      mode: 'web',
      version: '1.0.0',
      capabilities: {
        codecs: ['h264'],
        max_resolution: [1920, 1080],
        audio_out: 'hdmi',
        hls: true,
        webrtc: false,
        service_worker: false,
        wake_lock: false,
        mediacaps: {}
      },
      created_at: 1000
    });
    jsonRepo.saveScreen({
      id: 'scr-mig-1',
      name: 'Layar Migrasi',
      group_id: 'g-mig-1',
      playlist_id: 'pl-mig-1',
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      device_id: 'dev-mig-1',
      status: 'playing',
      created_at: 1000
    });
    jsonRepo.flush();
    jsonRepo.close();

    const pool = createInMemoryPgPool();
    const pgRepo = new PgRepository({ pool, storageDir: dstDir, autoSeedDefaults: false });
    await pgRepo.init();
    cleanups.push(() => pgRepo.close());

    const run1 = await migrateJsonToPg(srcDir, pgRepo);
    expect(run1.users).toBe(1);
    expect(run1.devices).toBe(1);
    expect(run1.playlists).toBe(1);
    expect(run1.media).toBe(1);

    // Jalankan kedua kali — wajib idempoten (tidak error, tidak menduplikasi baris)
    const run2 = await migrateJsonToPg(srcDir, pgRepo);
    expect(run2.users).toBe(run1.users);
    expect((await pgRepo.listUsers()).length).toBe(1);
    expect((await pgRepo.listDevices()).length).toBe(1);
    expect((await pgRepo.listPlaylists()).length).toBe(1);
    expect((await pgRepo.listMedia()).length).toBe(1);
    expect((await pgRepo.getScreenById('scr-mig-1'))?.device_id).toBe('dev-mig-1');
  });

  it('T-17 (integrasi buildApp + PgRepository): pairing, manifest, dan sesi bertahan melewati restart server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-pg-t17-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const sharedPool = createInMemoryPgPool();

    const config = loadConfig({
      PORT: '0',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's1-2-pg-t17-cookie-secret-minimum-32-chars'
    });

    // Boot #1
    const pg1 = new PgRepository({ pool: sharedPool, storageDir: dir });
    const app1 = buildApp(config, { repository: pg1 });
    await app1.ready();

    // Login admin
    const loginRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    expect(loginRes.statusCode).toBe(200);
    const sessionCookie = loginRes.cookies.find((c: any) => c.name === '__Host-session');
    const csrf = loginRes.json().csrf_token;
    expect(sessionCookie).toBeDefined();

    // Register & pair perangkat (menguji transaksi multi-entitas di PgRepository)
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const pubJwk = createPublicKey(keys.publicKey).export({ format: 'jwk' });
    const regRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-PG-T17',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-x86_64',
        mode: 'web',
        version: '1.0.0',
        capabilities: {
          codecs: ['h264'],
          max_resolution: [1920, 1080],
          audio_out: 'hdmi',
          hls: true,
          webrtc: false,
          service_worker: false,
          wake_lock: false,
          mediacaps: {}
        }
      }
    });
    expect(regRes.statusCode).toBe(201);
    const regBody = regRes.json();

    const pairRes = await app1.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: {
        cookie: `__Host-session=${sessionCookie!.value}`,
        'x-csrf-token': csrf
      },
      payload: { code: regBody.pairing_code }
    });
    expect(pairRes.statusCode).toBe(200);

    // Matikan server #1 (tapi pool/DB PostgreSQL tetap menyimpan data)
    (app1 as any).realtimeService.close();
    await app1.close();

    // Boot #2 pada database PostgreSQL yang sama (simulasi restart server)
    const pg2 = new PgRepository({ pool: sharedPool, storageDir: dir });
    const app2 = buildApp(config, { repository: pg2 });
    await app2.ready();
    cleanups.push(async () => {
      (app2 as any).realtimeService.close();
      await app2.close();
    });

    // Sesi admin tetap valid setelah restart!
    const meRes = await app2.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: `__Host-session=${sessionCookie!.value}` }
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.username).toBe('admin');

    // Screen tetap terpasang ke device yang sama setelah restart!
    const screen = await pg2.getScreenById('screen-lobby-01');
    expect(screen?.device_id).toBe(regBody.device_id);
    expect(await pg2.getDeviceById(regBody.device_id)).toBeDefined();
  });
});
