export type ScreenHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'identity_unknown'
  | 'revoked'
  | 'offline';

export interface ScreenDiagnostics {
  health_status?: ScreenHealthStatus;
  identity_status?: 'ok' | 'identity_unknown' | 'revoked' | 'unpaired';
  degraded_reason?: string | null;
  free_bytes?: number | null;
  temp_c?: number | null;
  cpu?: number | null;
  mem?: number | null;
  error_count?: number;
  uptime_s?: number | null;
  now_playing?: string | null;
  failed_assets?: string[];
  app_version?: string | null;
  manifest_version?: string | null;
  has_screenshot?: boolean;
  last_screenshot_at?: number | null;
  display?: {
    desired: 'on' | 'standby' | 'unknown';
    actual: 'on' | 'standby' | 'absent' | 'unknown';
  } | null;
  updated_at?: number | null;
}

export interface DiagnosticBadge {
  code: string;
  label: string;
  background: string;
  description: string;
}

export const LOW_DISK_THRESHOLD_BYTES = 512 * 1024 * 1024;
export const HIGH_TEMP_THRESHOLD_C = 80;

export function isLowDisk(freeBytes?: number | null): boolean {
  return typeof freeBytes === 'number' && Number.isFinite(freeBytes) && freeBytes < LOW_DISK_THRESHOLD_BYTES;
}

export function isHighTemp(tempC?: number | null): boolean {
  return typeof tempC === 'number' && Number.isFinite(tempC) && tempC >= HIGH_TEMP_THRESHOLD_C;
}

export function formatDiskSpace(freeBytes?: number | null): string {
  if (typeof freeBytes !== 'number' || !Number.isFinite(freeBytes) || freeBytes < 0) {
    return '—';
  }
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (freeBytes >= gib) {
    return `${(freeBytes / gib).toFixed(2)} GB bebas`;
  }
  if (freeBytes >= mib) {
    const label = `${Math.round(freeBytes / mib)} MB bebas`;
    return isLowDisk(freeBytes) ? `${label} (Rendah)` : label;
  }
  return `${Math.round(freeBytes / 1024)} KB bebas (Rendah)`;
}

export function formatTemperature(tempC?: number | null): string {
  if (typeof tempC !== 'number' || !Number.isFinite(tempC)) {
    return '—';
  }
  return `${tempC.toFixed(1)} °C`;
}

export function getDiagnosticBadge(screen: {
  status: string;
  diagnostics?: ScreenDiagnostics | null;
}): DiagnosticBadge {
  const health = screen.diagnostics?.health_status;
  if (health === 'revoked') {
    return {
      code: 'revoked',
      label: 'REVOKED',
      background: '#991b1b',
      description: 'Identitas perangkat telah dicabut; lakukan pairing ulang.'
    };
  }
  if (health === 'identity_unknown') {
    return {
      code: 'identity_unknown',
      label: 'IDENTITY UNKNOWN',
      background: '#7c2d12',
      description: 'Perangkat tidak dikenali server (identity_unknown); periksa atau pasangkan ulang.'
    };
  }
  if (health === 'degraded') {
    return {
      code: 'degraded',
      label: 'DEGRADED',
      background: '#b45309',
      description:
        screen.diagnostics?.degraded_reason || 'Layar mengalami degradasi (error/disk/suhu).'
    };
  }

  switch (screen.status) {
    case 'playing':
      return {
        code: 'playing',
        label: 'PLAYING',
        background: '#15803d',
        description: 'Layar aktif dan menayangkan konten normal.'
      };
    case 'locked':
      return {
        code: 'locked',
        label: 'LOCKED',
        background: '#b45309',
        description: 'Layar dalam status terkunci.'
      };
    case 'emergency':
      return {
        code: 'emergency',
        label: 'EMERGENCY',
        background: '#dc2626',
        description: 'Layar menayangkan konten darurat.'
      };
    case 'frozen':
      return {
        code: 'frozen',
        label: 'FROZEN',
        background: '#475569',
        description: 'Layar dibekukan sementara oleh administrator.'
      };
    default:
      return {
        code: 'offline',
        label: 'OFFLINE',
        background: '#b91c1c',
        description: 'Layar sedang luring atau belum dipasangkan.'
      };
  }
}
