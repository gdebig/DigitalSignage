import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventRecord, Screen } from '../db/types.js';
import { LOW_DISK_THRESHOLD_BYTES } from '../screens/diagnostics.js';

export type AlertKind = 'offline' | 'disk_low' | 'watchdog_restart' | 'update_rollback';
export type AlertSeverity = 'critical' | 'warning';

export interface AlertRules {
  offline_minutes: number;
  disk_low_enabled: boolean;
  watchdog_restart_enabled: boolean;
  update_rollback_enabled: boolean;
  event_window_hours: number;
}

export interface AlertItem {
  id: string;
  kind: AlertKind;
  severity: AlertSeverity;
  screen_id: string | null;
  screen_name: string | null;
  device_id: string | null;
  message: string;
  triggered_at: number;
  detail: Record<string, any>;
}

export interface AlertsReport {
  generated_at: number;
  rules: AlertRules;
  summary: {
    total_screens: number;
    online_screens: number;
    offline_screens: number;
    alerts_total: number;
    by_kind: Record<AlertKind, number>;
  };
  alerts: AlertItem[];
}

export const DEFAULT_ALERT_RULES: AlertRules = {
  offline_minutes: 5,
  disk_low_enabled: true,
  watchdog_restart_enabled: true,
  update_rollback_enabled: true,
  event_window_hours: 24
};

export class AlertRulesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AlertRulesValidationError';
  }
}

/**
 * S2-5: Layanan pelaporan & aturan peringatan armada (offline > X menit, disk_low,
 * watchdog_restart, update_rollback) dengan persistensi aturan atomik (0600).
 */
export class AlertingService {
  private readonly storePath: string;
  private rules: AlertRules = { ...DEFAULT_ALERT_RULES };

  constructor(private readonly storageDir: string) {
    this.storePath = join(storageDir, 'alert-rules.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!existsSync(this.storePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.storePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.rules = {
          offline_minutes:
            typeof parsed.offline_minutes === 'number' && parsed.offline_minutes > 0
              ? parsed.offline_minutes
              : DEFAULT_ALERT_RULES.offline_minutes,
          disk_low_enabled:
            typeof parsed.disk_low_enabled === 'boolean'
              ? parsed.disk_low_enabled
              : DEFAULT_ALERT_RULES.disk_low_enabled,
          watchdog_restart_enabled:
            typeof parsed.watchdog_restart_enabled === 'boolean'
              ? parsed.watchdog_restart_enabled
              : DEFAULT_ALERT_RULES.watchdog_restart_enabled,
          update_rollback_enabled:
            typeof parsed.update_rollback_enabled === 'boolean'
              ? parsed.update_rollback_enabled
              : DEFAULT_ALERT_RULES.update_rollback_enabled,
          event_window_hours:
            typeof parsed.event_window_hours === 'number' && parsed.event_window_hours > 0
              ? parsed.event_window_hours
              : DEFAULT_ALERT_RULES.event_window_hours
        };
      }
    } catch {
      this.rules = { ...DEFAULT_ALERT_RULES };
    }
  }

  private persistToDisk(): void {
    mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.storePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.rules, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.storePath);
  }

  getRules(): AlertRules {
    return { ...this.rules };
  }

  updateRules(patch: Partial<AlertRules>): AlertRules {
    const next: AlertRules = { ...this.rules };

    if (patch.offline_minutes !== undefined) {
      const val = Number(patch.offline_minutes);
      if (!Number.isFinite(val) || val < 1 || val > 10080) {
        throw new AlertRulesValidationError('offline_minutes wajib berada di antara 1 dan 10080 menit');
      }
      next.offline_minutes = Math.floor(val);
    }

    if (patch.event_window_hours !== undefined) {
      const val = Number(patch.event_window_hours);
      if (!Number.isFinite(val) || val < 1 || val > 720) {
        throw new AlertRulesValidationError('event_window_hours wajib berada di antara 1 dan 720 jam');
      }
      next.event_window_hours = Math.floor(val);
    }

    if (patch.disk_low_enabled !== undefined) {
      next.disk_low_enabled = Boolean(patch.disk_low_enabled);
    }
    if (patch.watchdog_restart_enabled !== undefined) {
      next.watchdog_restart_enabled = Boolean(patch.watchdog_restart_enabled);
    }
    if (patch.update_rollback_enabled !== undefined) {
      next.update_rollback_enabled = Boolean(patch.update_rollback_enabled);
    }

    this.rules = next;
    this.persistToDisk();
    return this.getRules();
  }

  evaluateAlerts(screens: Screen[], events: EventRecord[], nowMs = Date.now()): AlertsReport {
    const alerts: AlertItem[] = [];
    const screenByDevice = new Map<string, Screen>();
    for (const s of screens) {
      if (s.device_id) {
        screenByDevice.set(s.device_id, s);
      }
    }

    const offlineThresholdMs = this.rules.offline_minutes * 60 * 1000;
    const windowCutoffMs = nowMs - this.rules.event_window_hours * 3600 * 1000;
    const diskLowFlaggedScreens = new Set<string>();

    // 1. Aturan layar offline > offline_minutes & disk_low dari telemetri diagnostics
    for (const screen of screens) {
      if (screen.device_id) {
        const lastBeat = screen.last_heartbeat_at ?? screen.diagnostics?.updated_at ?? null;
        if (lastBeat !== null) {
          const silentMs = nowMs - lastBeat;
          if (silentMs >= offlineThresholdMs) {
            const offlineMinutes = Math.floor(silentMs / 60_000);
            alerts.push({
              id: `alert-offline-${screen.id}`,
              kind: 'offline',
              severity: screen.critical ? 'critical' : 'warning',
              screen_id: screen.id,
              screen_name: screen.name,
              device_id: screen.device_id,
              message: `Layar "${screen.name}" offline selama ${offlineMinutes} menit (batas ${this.rules.offline_minutes} menit)`,
              triggered_at: lastBeat,
              detail: { offline_minutes: offlineMinutes, threshold_minutes: this.rules.offline_minutes }
            });
          }
        }
      }

      if (
        this.rules.disk_low_enabled &&
        typeof screen.diagnostics?.free_bytes === 'number' &&
        screen.diagnostics.free_bytes < LOW_DISK_THRESHOLD_BYTES
      ) {
        diskLowFlaggedScreens.add(screen.id);
        alerts.push({
          id: `alert-disk-low-${screen.id}`,
          kind: 'disk_low',
          severity: 'warning',
          screen_id: screen.id,
          screen_name: screen.name,
          device_id: screen.device_id ?? null,
          message: `Ruang disk rendah pada layar "${screen.name}" (${Math.round(screen.diagnostics.free_bytes / (1024 * 1024))} MiB tersisa)`,
          triggered_at: screen.diagnostics.updated_at ?? nowMs,
          detail: { free_bytes: screen.diagnostics.free_bytes }
        });
      }
    }

    // 2. Aturan berbasis event terbaru dalam jendela pengamatan (`disk_low`, `watchdog_restart`, `update_rollback`)
    const recentEvents = events
      .filter((e) => e.ts >= windowCutoffMs)
      .sort((a, b) => b.ts - a.ts);

    for (const ev of recentEvents) {
      const screen = screenByDevice.get(ev.device_id) || null;
      if (!screen && screens.length > 0) {
        // Jika daftar layar sudah difilter menurut grup izin user, abaikan event di luar grup izin
        continue;
      }

      if (ev.kind === 'disk_low' && this.rules.disk_low_enabled) {
        if (screen && diskLowFlaggedScreens.has(screen.id)) continue;
        if (screen) diskLowFlaggedScreens.add(screen.id);
        alerts.push({
          id: `alert-event-${ev.id}`,
          kind: 'disk_low',
          severity: 'warning',
          screen_id: screen?.id ?? null,
          screen_name: screen?.name ?? null,
          device_id: ev.device_id,
          message: `Event disk_low diterima dari ${screen?.name || ev.device_id}`,
          triggered_at: ev.ts,
          detail: ev.detail || {}
        });
      } else if (ev.kind === 'watchdog_restart' && this.rules.watchdog_restart_enabled) {
        alerts.push({
          id: `alert-event-${ev.id}`,
          kind: 'watchdog_restart',
          severity: 'warning',
          screen_id: screen?.id ?? null,
          screen_name: screen?.name ?? null,
          device_id: ev.device_id,
          message: `Watchdog me-restart node ${screen?.name || ev.device_id}`,
          triggered_at: ev.ts,
          detail: ev.detail || {}
        });
      } else if (ev.kind === 'update_rollback' && this.rules.update_rollback_enabled) {
        alerts.push({
          id: `alert-event-${ev.id}`,
          kind: 'update_rollback',
          severity: 'critical',
          screen_id: screen?.id ?? null,
          screen_name: screen?.name ?? null,
          device_id: ev.device_id,
          message: `Pembaruan gagal dan di-rollback otomatis pada ${screen?.name || ev.device_id}`,
          triggered_at: ev.ts,
          detail: ev.detail || {}
        });
      }
    }

    const byKind: Record<AlertKind, number> = {
      offline: 0,
      disk_low: 0,
      watchdog_restart: 0,
      update_rollback: 0
    };
    for (const a of alerts) {
      byKind[a.kind] += 1;
    }

    const onlineScreens = screens.filter((s) => s.status === 'playing' || s.status === 'locked').length;
    const offlineScreens = screens.filter((s) => s.status === 'offline').length;

    return {
      generated_at: nowMs,
      rules: this.getRules(),
      summary: {
        total_screens: screens.length,
        online_screens: onlineScreens,
        offline_screens: offlineScreens,
        alerts_total: alerts.length,
        by_kind: byKind
      },
      alerts
    };
  }
}
