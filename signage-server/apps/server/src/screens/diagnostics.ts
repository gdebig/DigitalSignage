import type { Repository } from '../db/repository.js';
import type {
  Device,
  EventRecord,
  Screen,
  ScreenDiagnostics,
  ScreenHealthStatus,
  ScreenIdentityStatus
} from '../db/types.js';

export const LOW_DISK_THRESHOLD_BYTES = 512 * 1024 * 1024; // 512 MiB
export const HIGH_TEMP_THRESHOLD_C = 80; // 80 °C

function toFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return undefined;
}

/**
 * Menggabungkan telemetri terbaru dari WS heartbeat / WS status / POST /api/v1/player/status
 * ke field `screen.diagnostics` tanpa menimpa metrik lama dengan `undefined`.
 */
export function mergeScreenTelemetry(
  existing: ScreenDiagnostics | null | undefined,
  patch: Record<string, any> | null | undefined,
  now = Date.now()
): ScreenDiagnostics {
  const next: ScreenDiagnostics = { ...(existing || {}) };
  if (!patch || typeof patch !== 'object') {
    next.updated_at = now;
    return next;
  }

  const freeBytes = toFiniteNumber(patch.free_bytes);
  if (freeBytes !== undefined && freeBytes >= 0) next.free_bytes = freeBytes;

  const tempC = toFiniteNumber(patch.temp_c ?? patch.temperature_c ?? patch.temperature);
  if (tempC !== undefined) next.temp_c = tempC;

  const cpu = toFiniteNumber(patch.cpu);
  if (cpu !== undefined) next.cpu = cpu;

  const mem = toFiniteNumber(patch.mem);
  if (mem !== undefined) next.mem = mem;

  const errorCount = toFiniteNumber(patch.error_count);
  if (errorCount !== undefined && errorCount >= 0) next.error_count = Math.floor(errorCount);

  const uptimeS = toFiniteNumber(patch.uptime_s);
  if (uptimeS !== undefined && uptimeS >= 0) next.uptime_s = uptimeS;

  if (patch.now_playing !== undefined) {
    next.now_playing = patch.now_playing === null ? null : String(patch.now_playing);
  }
  if (Array.isArray(patch.failed_assets)) {
    next.failed_assets = patch.failed_assets.map(String);
  }
  if (typeof patch.app_version === 'string' && patch.app_version.trim()) {
    next.app_version = patch.app_version.trim();
  }
  if (typeof patch.manifest_version === 'string' && patch.manifest_version.trim()) {
    next.manifest_version = patch.manifest_version.trim();
  }
  if (typeof patch.degraded_reason === 'string') {
    next.degraded_reason = patch.degraded_reason.trim() || null;
  }
  if (patch.display && typeof patch.display === 'object') {
    const desired = patch.display.desired;
    const actual = patch.display.actual;
    const validDesired = desired === 'on' || desired === 'standby' || desired === 'unknown' ? desired : 'unknown';
    const validActual =
      actual === 'on' || actual === 'standby' || actual === 'absent' || actual === 'unknown' ? actual : 'unknown';
    next.display = { desired: validDesired, actual: validActual };
  }

  next.updated_at = now;
  return next;
}

/**
 * Menghitung ringkasan diagnosis lengkap untuk layar CMS (S1-8):
 * - identity_unknown / revoked / degraded / healthy / offline
 * - ruang disk, suhu, error_count, screenshot dari berkas
 */
export function computeScreenDiagnostics(
  screen: Screen,
  device: Device | undefined,
  events: EventRecord[]
): ScreenDiagnostics {
  const stored = screen.diagnostics || {};
  const deviceEvents = screen.device_id
    ? events.filter((e) => e.device_id === screen.device_id).sort((a, b) => b.ts - a.ts)
    : [];

  const latestIdentityEvent = deviceEvents.find(
    (e) => e.kind === 'identity_revoked' || e.kind === 'identity_unknown'
  );
  const latestDiskLow = deviceEvents.find((e) => e.kind === 'disk_low');
  const recentRenderErrors = deviceEvents.filter((e) => e.kind === 'render_error').length;

  let identityStatus: ScreenIdentityStatus = 'unpaired';
  if (screen.device_id) {
    if (device?.revoked_at) {
      identityStatus = 'revoked';
    } else if (!device) {
      identityStatus = 'identity_unknown';
    } else if (latestIdentityEvent && latestIdentityEvent.ts >= device.created_at) {
      identityStatus =
        latestIdentityEvent.kind === 'identity_revoked' ? 'revoked' : 'identity_unknown';
    } else {
      identityStatus = 'ok';
    }
  }

  const freeBytes = stored.free_bytes ?? null;
  const tempC = stored.temp_c ?? null;
  const failedAssets = Array.isArray(stored.failed_assets) ? stored.failed_assets : [];
  const errorCount =
    typeof stored.error_count === 'number' && Number.isFinite(stored.error_count)
      ? stored.error_count
      : recentRenderErrors;

  const degradedReasons: string[] = [];
  if (stored.degraded_reason) degradedReasons.push(stored.degraded_reason);
  if (errorCount > 0) degradedReasons.push(`error_count=${errorCount}`);
  if (failedAssets.length > 0) degradedReasons.push(`aset gagal (${failedAssets.length})`);
  if (freeBytes !== null && freeBytes < LOW_DISK_THRESHOLD_BYTES) {
    degradedReasons.push('ruang disk rendah');
  } else if (latestDiskLow && (!stored.updated_at || latestDiskLow.ts >= stored.updated_at)) {
    degradedReasons.push('ruang disk rendah');
  }
  if (tempC !== null && tempC >= HIGH_TEMP_THRESHOLD_C) {
    degradedReasons.push(`suhu tinggi (${tempC.toFixed(1)} °C)`);
  }

  let healthStatus: ScreenHealthStatus;
  if (identityStatus === 'revoked') {
    healthStatus = 'revoked';
  } else if (identityStatus === 'identity_unknown') {
    healthStatus = 'identity_unknown';
  } else if (degradedReasons.length > 0) {
    healthStatus = 'degraded';
  } else if (screen.status === 'offline' || !screen.device_id) {
    healthStatus = 'offline';
  } else {
    healthStatus = 'healthy';
  }

  return {
    ...stored,
    health_status: healthStatus,
    identity_status: identityStatus,
    degraded_reason: degradedReasons.length > 0 ? degradedReasons.join('; ') : null,
    free_bytes: freeBytes,
    temp_c: tempC,
    cpu: stored.cpu ?? null,
    mem: stored.mem ?? null,
    error_count: errorCount,
    uptime_s: stored.uptime_s ?? null,
    now_playing: stored.now_playing ?? null,
    failed_assets: failedAssets,
    app_version: stored.app_version ?? device?.version ?? null,
    manifest_version: stored.manifest_version ?? null,
    has_screenshot: Boolean(screen.last_screenshot_path || screen.last_screenshot),
    last_screenshot_at: screen.last_screenshot_at ?? null,
    display: stored.display ?? null,
    updated_at: stored.updated_at ?? screen.last_heartbeat_at ?? null
  };
}

export async function enrichScreenWithDiagnostics(db: Repository, screen: Screen): Promise<Screen> {
  const [device, events] = await Promise.all([
    screen.device_id ? db.getDeviceById(screen.device_id) : Promise.resolve(undefined),
    screen.device_id ? db.listEvents(screen.device_id) : Promise.resolve([])
  ]);
  return {
    ...screen,
    diagnostics: computeScreenDiagnostics(screen, device, events)
  };
}

export async function enrichScreensWithDiagnostics(db: Repository, screens: Screen[]): Promise<Screen[]> {
  const [devices, events] = await Promise.all([db.listDevices(), db.listEvents()]);
  const deviceById = new Map<string, Device>();
  for (const d of devices) {
    deviceById.set(d.id, d);
  }
  return screens.map((screen) => ({
    ...screen,
    diagnostics: computeScreenDiagnostics(
      screen,
      screen.device_id ? deviceById.get(screen.device_id) : undefined,
      events
    )
  }));
}
