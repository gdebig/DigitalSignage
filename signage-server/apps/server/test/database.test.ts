import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../src/db/database.js';

/**
 * S0-2 — Persistensi `db.json` Atomik, Debounce 500ms, Fallback `.bak`, Fail-Closed, & Ekstraksi Screenshot
 * Referensi: docs/IMPLEMENTATION_PLAN.md S0-2, docs/ARCHITECTURE.md §4.1 (T-10, T-19).
 */
describe('S0-2: Atomic Debounced db.json, .bak Recovery & External Screenshots', () => {
  const dirsToClean: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirsToClean.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirsToClean.length > 0) {
      const dir = dirsToClean.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(a) recovers valid data from db.json.bak when db.json is truncated/corrupted mid-flush', () => {
    const dir = makeTempDir('signage-s02-bak-');
    const db1 = new Database(dir) as any;

    db1.saveScreen({
      id: 'screen-critical-01',
      name: 'Layar Koridor Utama',
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: true,
      status: 'playing',
      created_at: Date.now()
    });
    expect(typeof db1.flush).toBe('function');
    db1.flush();

    // Perform a second mutation + flush so db.json.bak is guaranteed populated with valid prior snapshot
    db1.saveGroup({
      id: 'grp-bak-test',
      name: 'Grup Backup',
      playlist_id: null,
      created_at: Date.now()
    });
    db1.flush();
    db1.close?.();

    const dbPath = join(dir, 'db.json');
    const bakPath = join(dir, 'db.json.bak');
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(bakPath)).toBe(true);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(statSync(bakPath).mode & 0o777).toBe(0o600);

    // Simulate crash mid-flush: corrupt/truncate db.json AND leave partial .tmp file
    writeFileSync(dbPath, '{"users": [TRUNCATED_CRASH', { mode: 0o600 });
    writeFileSync(join(dir, 'db.json.99999.tmp'), '{"partial":', { mode: 0o600 });

    // Reboot must recover cleanly from db.json.bak!
    const db2 = new Database(dir) as any;
    const recoveredScreen = db2.getScreenById('screen-critical-01');
    expect(recoveredScreen).toBeDefined();
    expect(recoveredScreen.name).toBe('Layar Koridor Utama');
    db2.close?.();
  });

  it('(b) throws a clear fatal error when BOTH db.json and db.json.bak are corrupted (never starts empty)', () => {
    const dir = makeTempDir('signage-s02-corrupt-');
    writeFileSync(join(dir, 'db.json'), '{CORRUPT_PRIMARY', { mode: 0o600 });
    writeFileSync(join(dir, 'db.json.bak'), '{CORRUPT_BACKUP', { mode: 0o600 });

    expect(() => new Database(dir)).toThrow(/db\.json/i);
  });

  it('(c) debounces 1000 saveScreen calls within 1 second into <= 3 disk writes', async () => {
    const dir = makeTempDir('signage-s02-debounce-');
    const db = new Database(dir) as any;

    // Reset flush counter after initial boot write
    const initialWrites = typeof db.getFlushCount === 'function' ? db.getFlushCount() : 0;
    const baseScreen = db.getScreenById('screen-lobby-01')!;

    // Simulate 1000 rapid heartbeat saveScreen calls spread across ~600ms
    for (let i = 0; i < 1000; i++) {
      db.saveScreen({
        ...baseScreen,
        status: 'playing',
        last_heartbeat_at: Date.now() + i
      });
    }

    // Immediately after synchronous burst, writes must be <= 1
    expect(typeof db.getFlushCount).toBe('function');
    const writesDuringBurst = db.getFlushCount() - initialWrites;
    expect(writesDuringBurst).toBeLessThanOrEqual(1);

    // Wait 650ms for debounced flush to complete
    await new Promise((r) => setTimeout(r, 650));
    const writesAfterDebounce = db.getFlushCount() - initialWrites;
    expect(writesAfterDebounce).toBeGreaterThanOrEqual(1);
    expect(writesAfterDebounce).toBeLessThanOrEqual(3);

    db.close?.();
  });

  it('(d) stores screenshots in STORAGE_DIR/screenshots/<screen_id>.jpg, migrates legacy base64, and keeps db.json free of base64', () => {
    const dir = makeTempDir('signage-s02-screenshots-');
    // Minimal valid JPEG bytes encoded as data URL
    const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const dataUrl = `data:image/jpeg;base64,${sampleJpeg.toString('base64')}`;

    // 1. Live screenshot save via saveScreenScreenshot
    const db = new Database(dir) as any;
    expect(typeof db.saveScreenScreenshot).toBe('function');
    expect(typeof db.readScreenScreenshotDataUrl).toBe('function');

    db.saveScreenScreenshot('screen-lobby-01', dataUrl, 1765000000000);
    db.flush();

    const screenshotFile = join(dir, 'screenshots', 'screen-lobby-01.jpg');
    expect(existsSync(screenshotFile)).toBe(true);
    expect(statSync(screenshotFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(screenshotFile)).toEqual(sampleJpeg);

    const rawDb = readFileSync(join(dir, 'db.json'), 'utf-8');
    expect(rawDb).not.toContain('data:image/');
    expect(rawDb).not.toContain(sampleJpeg.toString('base64'));
    expect(rawDb).not.toContain('"last_screenshot":');

    const readBack = db.readScreenScreenshotDataUrl('screen-lobby-01');
    expect(readBack).toBe(dataUrl);
    db.close?.();

    // 2. One-time legacy migration: db.json containing old base64 `last_screenshot`
    const legacyDir = makeTempDir('signage-s02-legacy-');
    writeFileSync(
      join(legacyDir, 'db.json'),
      JSON.stringify({
        users: [],
        screens: [
          {
            id: 'screen-legacy-01',
            name: 'Legacy Screen',
            orientation: 'landscape',
            timezone: 'Asia/Jakarta',
            critical: false,
            status: 'playing',
            last_screenshot: dataUrl,
            last_screenshot_at: 1765000001234,
            created_at: 1765000000000
          }
        ],
        groups: [],
        playlists: [],
        devices: [],
        pairings: [],
        media: [],
        auditLogs: []
      }),
      { mode: 0o600 }
    );

    const migratedDb = new Database(legacyDir) as any;
    migratedDb.flush();
    const migratedFile = join(legacyDir, 'screenshots', 'screen-legacy-01.jpg');
    expect(existsSync(migratedFile)).toBe(true);
    expect(readFileSync(migratedFile)).toEqual(sampleJpeg);

    const migratedRawDb = readFileSync(join(legacyDir, 'db.json'), 'utf-8');
    expect(migratedRawDb).not.toContain('data:image/');
    expect(migratedRawDb).not.toContain(sampleJpeg.toString('base64'));
    expect(migratedDb.readScreenScreenshotDataUrl('screen-legacy-01')).toBe(dataUrl);
    migratedDb.close?.();
  });
});
