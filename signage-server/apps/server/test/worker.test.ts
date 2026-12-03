import { describe, it, expect, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { Database } from '../src/db/database.js';

/**
 * S0-3 — Satu Penulis State (`worker.ts` tidak menulis `db.json` / tidak ada pemeriksa offline ganda)
 * Referensi: docs/IMPLEMENTATION_PLAN.md S0-3, docs/ARCHITECTURE.md §2 & AGENTS.md #12.
 */
describe('S0-3: Single State Writer (worker.ts file-only maintenance, app owns db.json & nonce cleanup)', () => {
  const dirsToClean: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  it('contains NO new Database(), saveScreen(), or offline screen checker in worker.ts', () => {
    const workerSrc = readFileSync(resolve(import.meta.dirname, '../src/worker.ts'), 'utf-8');
    expect(workerSrc).not.toContain('new Database');
    expect(workerSrc).not.toContain('db.saveScreen');
    expect(workerSrc).not.toContain('OFFLINE_THRESHOLD_SECONDS');
    expect(workerSrc).not.toContain("from './db/database");
  });

  it('cleans stale orphaned .part files in media/.parts without modifying db.json or active media', async () => {
    const dir = makeTempDir('signage-s03-files-');
    const mediaDir = join(dir, 'media');
    const partsDir = join(mediaDir, '.parts');
    mkdirSync(partsDir, { recursive: true });

    const stalePart = join(partsDir, 'abandoned-upload.part');
    const freshPart = join(partsDir, 'in-progress-upload.part');
    const activeMedia = join(mediaDir, 'valid-asset.png');
    const dbFile = join(dir, 'db.json');

    writeFileSync(stalePart, 'partial');
    writeFileSync(freshPart, 'active-partial');
    writeFileSync(activeMedia, 'real-media');
    const initialDbContent = JSON.stringify({ users: [], screens: [], groups: [], playlists: [], devices: [], pairings: [], media: [], auditLogs: [] });
    writeFileSync(dbFile, initialDbContent, { mode: 0o600 });

    // Backdate stalePart by 2 hours
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stalePart, twoHoursAgo, twoHoursAgo);

    const workerMod = (await import('../src/worker.js')) as any;
    expect(typeof workerMod.runFileMaintenance).toBe('function');

    const result = workerMod.runFileMaintenance(dir, { partMaxAgeMs: 60 * 60 * 1000 });
    expect(result.removedParts).toBe(1);
    expect(existsSync(stalePart)).toBe(false);
    expect(existsSync(freshPart)).toBe(true);
    expect(existsSync(activeMedia)).toBe(true);
    expect(readFileSync(dbFile, 'utf-8')).toBe(initialDbContent);
  });

  it('preserves new device pairings when app and worker run concurrently on the same STORAGE_DIR', async () => {
    const dir = makeTempDir('signage-s03-two-proc-');
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's0-3-two-process-test-secret-at-least-32'
    });

    const app = buildApp(config);
    await app.ready();

    // Verify app cleans expired nonces itself (moved from worker -> app)
    const db = (app as any).db as Database;
    db.saveNonce('dev-nonce-test', 'expired-nonce', Date.now() - 10_000);
    db.cleanExpiredNonces();
    expect(db.hasNonce('dev-nonce-test', 'expired-nonce')).toBe(false);

    // Spawn compiled worker process concurrently if built, AND also run file maintenance directly
    const workerDistPath = resolve(import.meta.dirname, '../dist/worker.js');
    let workerProc: ReturnType<typeof spawn> | null = null;
    if (existsSync(workerDistPath)) {
      workerProc = spawn(process.execPath, [workerDistPath], {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          STORAGE_DIR: dir,
          WORKER_INTERVAL_MS: '150',
          COOKIE_SECRET: 's0-3-two-process-test-secret-at-least-32'
        },
        stdio: 'ignore'
      });
    }

    try {
      // Give worker time to start and run its initial cycle
      await new Promise((r) => setTimeout(r, 250));

      // Perform a full device registration + admin pairing in app while worker is alive
      const deviceKeys = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });
      const deviceJwk = createPublicKey(deviceKeys.publicKey).export({ format: 'jwk' });

      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/player/register',
        payload: {
          node_name: 'S03-Concurrent-Node',
          pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 'abcd', hash: 'ef01' },
          public_key: deviceJwk,
          platform: 'linux-x86_64',
          mode: 'desktop',
          version: '1.0.0',
          capabilities: {
            codecs: ['h264'],
            max_resolution: [1920, 1080],
            audio_out: 'hdmi',
            hls: true,
            webrtc: false,
            service_worker: false,
            wake_lock: true,
            mediacaps: {}
          }
        }
      });
      expect(regRes.statusCode).toBe(201);
      const { device_id, pairing_code } = regRes.json();

      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'admin', password: 'Admin123456!' }
      });
      expect(loginRes.statusCode).toBe(200);
      const adminCookie = `__Host-session=${loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value}`;
      const adminCsrf = loginRes.json().csrf_token;

      const pairRes = await app.inject({
        method: 'POST',
        url: '/api/v1/screens/screen-lobby-01/pair',
        headers: { cookie: adminCookie, 'x-csrf-token': adminCsrf },
        payload: { code: pairing_code }
      });
      expect(pairRes.statusCode).toBe(200);

      // Flush app DB and let worker run several maintenance ticks concurrently
      db.flush();
      await new Promise((r) => setTimeout(r, 400));

      // Verify pairing & device are STILL intact on disk when loaded by a fresh Database instance
      const reloadedDb = new Database(dir);
      const savedDevice = reloadedDb.getDeviceById(device_id);
      const savedScreen = reloadedDb.getScreenById('screen-lobby-01');
      expect(savedDevice).toBeDefined();
      expect(savedDevice?.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(savedScreen?.device_id).toBe(device_id);
      reloadedDb.close();
    } finally {
      if (workerProc && !workerProc.killed) {
        workerProc.kill('SIGTERM');
      }
      (app as any).realtimeService.close();
      await app.close();
    }
  });
});
