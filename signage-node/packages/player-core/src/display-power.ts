import type {
  DisplayPowerActual,
  DisplayPowerDesired,
  DisplayPowerStatus,
  PowerPolicy
} from '@signage/protocol';
import type { DisplayPowerAdapter } from './adapters.js';

function parseHhMmToMinutes(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function getLocalDayAndMinutes(timestampMs: number, timezone: string): { day: string; minutes: number } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone || 'UTC',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(new Date(timestampMs));
  let day = 'MO';
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') day = p.value.toUpperCase().slice(0, 2);
    if (p.type === 'hour') {
      const h = parseInt(p.value, 10);
      hour = h === 24 ? 0 : h;
    }
    if (p.type === 'minute') minute = parseInt(p.value, 10);
  }
  return { day, minutes: hour * 60 + minute };
}

/**
 * N2-3: Mengevaluasi jadwal `policy.power{windows[], tz}` pada `timestampMs`.
 * Mengembalikan `'on'` bila waktu jatuh di dalam salah satu jendela aktif, atau `'standby'` di luar jendela.
 * Mendukung jendela lintas tengah malam (mis. `22:00` s.d. `06:00`).
 */
export function evaluatePowerPolicy(
  policy: PowerPolicy | undefined | null,
  timestampMs: number = Date.now()
): 'on' | 'standby' {
  if (!policy || !Array.isArray(policy.windows) || policy.windows.length === 0) {
    return 'on';
  }
  const { day, minutes } = getLocalDayAndMinutes(timestampMs, policy.tz || 'UTC');

  for (const win of policy.windows) {
    if (win.days && win.days.length > 0 && !win.days.includes(day as any)) {
      continue;
    }
    const onMin = parseHhMmToMinutes(win.on);
    const offMin = parseHhMmToMinutes(win.off);
    if (onMin === null || offMin === null) continue;

    if (onMin === offMin) {
      return 'on';
    }
    if (onMin < offMin) {
      if (minutes >= onMin && minutes < offMin) return 'on';
    } else {
      // Lintas tengah malam (contoh 22:00 - 06:00)
      if (minutes >= onMin || minutes < offMin) return 'on';
    }
  }

  return 'standby';
}

export interface DisplayPowerControllerOptions {
  nowProvider?: () => number;
  /** Masa tunggu saat display hilang sebelum 1× recovery reboot (default 60 dtk). */
  absentGraceMs?: number;
  onRecoveryReboot?: () => Promise<void> | void;
}

/**
 * N2-3: Pengontrol daya layar CEC + kebijakan "display hilang ≠ crash":
 * - Menunggu hingga `absentGraceMs` (≤ 60 dtk) saat TV/display hilang (`actual === 'absent'`) tanpa crash.
 * - Jika masih hilang melewati batas, memicu `onRecoveryReboot` MAKSIMAL 1× (tidak pernah loop reboot).
 */
export class DisplayPowerController {
  private desiredState: DisplayPowerDesired = 'on';
  private lastActualState: DisplayPowerActual = 'unknown';
  private absentSinceMs: number | null = null;
  private recoveryRebootCount = 0;
  private readonly nowProvider: () => number;
  private readonly absentGraceMs: number;
  private readonly onRecoveryReboot?: () => Promise<void> | void;

  constructor(
    private readonly adapter: DisplayPowerAdapter,
    options: DisplayPowerControllerOptions = {}
  ) {
    this.nowProvider = options.nowProvider ?? (() => Date.now());
    this.absentGraceMs = options.absentGraceMs ?? 60_000;
    this.onRecoveryReboot = options.onRecoveryReboot;
  }

  getDesiredState(): DisplayPowerDesired {
    return this.desiredState;
  }

  getStatus(): DisplayPowerStatus {
    return {
      desired: this.desiredState,
      actual: this.lastActualState
    };
  }

  async setDesiredPower(state: 'on' | 'standby'): Promise<void> {
    this.desiredState = state;
    await this.adapter.setPower(state);
  }

  async applyPolicy(policy: PowerPolicy | undefined | null, nowMs: number = this.nowProvider()): Promise<'on' | 'standby'> {
    const target = evaluatePowerPolicy(policy, nowMs);
    if (target !== this.desiredState) {
      await this.setDesiredPower(target);
    }
    return target;
  }

  async pollDisplayHealth(): Promise<{
    actual: DisplayPowerActual;
    desired: DisplayPowerDesired;
    absentDurationMs: number;
    rebootTriggered: boolean;
  }> {
    const actual = await this.adapter.getActualState();
    this.lastActualState = actual;
    const now = this.nowProvider();

    if (actual !== 'absent') {
      this.absentSinceMs = null;
      return {
        actual,
        desired: this.desiredState,
        absentDurationMs: 0,
        rebootTriggered: false
      };
    }

    if (this.absentSinceMs === null) {
      this.absentSinceMs = now;
    }
    const absentDurationMs = Math.max(0, now - this.absentSinceMs);

    if (absentDurationMs >= this.absentGraceMs && this.recoveryRebootCount < 1) {
      this.recoveryRebootCount += 1;
      await this.onRecoveryReboot?.();
      return {
        actual,
        desired: this.desiredState,
        absentDurationMs,
        rebootTriggered: true
      };
    }

    return {
      actual,
      desired: this.desiredState,
      absentDurationMs,
      rebootTriggered: false
    };
  }
}
