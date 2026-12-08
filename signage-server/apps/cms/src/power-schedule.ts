export type PowerDayCode = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU';

export interface PowerWindowItem {
  days?: PowerDayCode[];
  on: string;
  off: string;
}

export interface PowerSchedulePolicy {
  windows: PowerWindowItem[];
  tz: string;
}

export interface DisplayPowerInfo {
  desired: 'on' | 'standby' | 'unknown';
  actual: 'on' | 'standby' | 'absent' | 'unknown';
}

const HHMM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const VALID_DAYS = new Set<PowerDayCode>(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

export function validatePowerWindow(win: PowerWindowItem): boolean {
  if (!win || typeof win !== 'object') return false;
  if (!HHMM_REGEX.test(String(win.on || '')) || !HHMM_REGEX.test(String(win.off || ''))) {
    return false;
  }
  if (win.days !== undefined) {
    if (!Array.isArray(win.days)) return false;
    for (const d of win.days) {
      if (!VALID_DAYS.has(d)) return false;
    }
  }
  return true;
}

export function formatPowerScheduleSummary(power?: PowerSchedulePolicy | null): string {
  if (!power || !Array.isArray(power.windows) || power.windows.length === 0) {
    return 'Selalu menyala (tanpa jadwal daya)';
  }
  const parts = power.windows.map((w) => {
    const dayPrefix = w.days && w.days.length > 0 ? `${w.days.join(',')} ` : 'Setiap hari ';
    return `${dayPrefix}${w.on}–${w.off}`;
  });
  return `${parts.join(' | ')} (${power.tz || 'UTC'})`;
}

export function formatDisplayPowerBadge(display?: DisplayPowerInfo | null): {
  label: string;
  mismatch: boolean;
  color: string;
} {
  if (!display) {
    return { label: 'Daya: —', mismatch: false, color: '#94a3b8' };
  }
  const mismatch =
    display.desired !== 'unknown' &&
    display.actual !== 'unknown' &&
    display.desired !== display.actual;

  const label = `Daya: ${display.desired} / aktual: ${display.actual}`;
  if (display.actual === 'absent') {
    return { label, mismatch: true, color: '#fbbf24' };
  }
  if (mismatch) {
    return { label, mismatch: true, color: '#f97316' };
  }
  return {
    label,
    mismatch: false,
    color: display.actual === 'on' ? '#4ade80' : '#94a3b8'
  };
}
