import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';

describe('S2-5 — Pelaporan & Aturan Peringatan (offline > X menit, disk_low, watchdog_restart, update_rollback)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('evaluates configurable alert rules for offline > X min, disk_low, watchdog_restart, and update_rollback with fleet reporting summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-s2-5-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const config = loadConfig({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: dir,
      COOKIE_SECRET: 's2-5-cookie-secret-minimum-32-chars-long'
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

    // 1. Tanpa sesi -> 401
    expect((await app.inject({ method: 'GET', url: '/api/v1/alerts' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/alerts/rules' })).statusCode).toBe(401);

    // 2. Validasi & ubah aturan (offline_minutes = 10; tolak <= 0)
    const badRules = await app.inject({
      method: 'PUT',
      url: '/api/v1/alerts/rules',
      headers: adminHeaders,
      payload: { offline_minutes: 0 }
    });
    expect(badRules.statusCode).toBe(400);

    const setRules = await app.inject({
      method: 'PUT',
      url: '/api/v1/alerts/rules',
      headers: adminHeaders,
      payload: {
        offline_minutes: 10,
        disk_low_enabled: true,
        watchdog_restart_enabled: true,
        update_rollback_enabled: true,
        event_window_hours: 24
      }
    });
    expect(setRules.statusCode).toBe(200);
    expect(setRules.json().offline_minutes).toBe(10);

    // 3. Siapkan skenario 2 layar + event disk_low, watchdog_restart, update_rollback
    const now = Date.now();
    const db = (app as any).db;

    // Layar 1: offline 15 menit (> 10 menit -> memicu offline) + watchdog_restart + update_rollback
    await db.saveScreen({
      id: 'scr-offline-long',
      name: 'Layar Koridor A',
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: true,
      device_id: 'dev-alert-1',
      status: 'offline',
      last_heartbeat_at: now - 15 * 60 * 1000,
      created_at: now - 86_400_000
    });

    // Layar 2: baru offline 2 menit (< 10 menit -> TIDAK memicu offline), tapi disk_low via diagnostics & event
    await db.saveScreen({
      id: 'scr-disk-low',
      name: 'Layar Kantin B',
      orientation: 'landscape',
      timezone: 'Asia/Jakarta',
      critical: false,
      device_id: 'dev-alert-2',
      status: 'playing',
      last_heartbeat_at: now - 2 * 60 * 1000,
      diagnostics: { free_bytes: 128 * 1024 * 1024 },
      created_at: now - 86_400_000
    });

    await db.saveEvent({
      id: 'ev-disk-low',
      device_id: 'dev-alert-2',
      kind: 'disk_low',
      detail: { free_bytes: 128 * 1024 * 1024 },
      ts: now - 60_000
    });
    await db.saveEvent({
      id: 'ev-wd-restart',
      device_id: 'dev-alert-1',
      kind: 'watchdog_restart',
      detail: { reason: 'renderer_freeze' },
      ts: now - 120_000
    });
    await db.saveEvent({
      id: 'ev-upd-rollback',
      device_id: 'dev-alert-1',
      kind: 'update_rollback',
      detail: { from_version: '1.2.0', to_version: '1.1.0', failures: 3 },
      ts: now - 180_000
    });

    // 4. Evaluasi peringatan via GET /api/v1/alerts
    const alertsRes = await app.inject({
      method: 'GET',
      url: '/api/v1/alerts',
      headers: adminHeaders
    });
    expect(alertsRes.statusCode).toBe(200);
    const report = alertsRes.json();

    const kinds = new Set(report.alerts.map((a: any) => a.kind));
    expect(kinds.has('offline')).toBe(true);
    expect(kinds.has('disk_low')).toBe(true);
    expect(kinds.has('watchdog_restart')).toBe(true);
    expect(kinds.has('update_rollback')).toBe(true);

    // Hanya scr-offline-long yang memicu offline (scr-disk-low tidak)
    const offlineAlerts = report.alerts.filter((a: any) => a.kind === 'offline');
    expect(offlineAlerts.some((a: any) => a.screen_id === 'scr-offline-long')).toBe(true);
    expect(offlineAlerts.some((a: any) => a.screen_id === 'scr-disk-low')).toBe(false);

    // Ringkasan pelaporan armada
    expect(report.summary.alerts_total).toBe(report.alerts.length);
    expect(report.summary.by_kind.offline).toBeGreaterThanOrEqual(1);
    expect(report.summary.by_kind.disk_low).toBeGreaterThanOrEqual(1);
    expect(report.summary.by_kind.watchdog_restart).toBeGreaterThanOrEqual(1);
    expect(report.summary.by_kind.update_rollback).toBeGreaterThanOrEqual(1);

    // 5. Nonaktifkan aturan watchdog_restart -> tidak muncul lagi
    const disableWd = await app.inject({
      method: 'PUT',
      url: '/api/v1/alerts/rules',
      headers: adminHeaders,
      payload: { watchdog_restart_enabled: false }
    });
    expect(disableWd.statusCode).toBe(200);

    const alertsAfter = await app.inject({
      method: 'GET',
      url: '/api/v1/alerts',
      headers: adminHeaders
    });
    expect(alertsAfter.json().alerts.some((a: any) => a.kind === 'watchdog_restart')).toBe(false);
  });
});
