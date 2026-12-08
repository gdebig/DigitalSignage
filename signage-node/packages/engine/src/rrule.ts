/**
 * Recurrence rule evaluation for signage schedules.
 * Supports standard RRULE subset: FREQ (DAILY, WEEKLY), INTERVAL, BYDAY (MO,TU,WE,TH,FR,SA,SU),
 * BYHOUR, BYMINUTE, UNTIL, COUNT.
 */

export interface ParsedRRule {
  freq: 'DAILY' | 'WEEKLY' | 'HOURLY';
  interval: number;
  byDay?: string[]; // e.g. ['MO', 'TU', 'WE']
  byHour?: number[];
  byMinute?: number[];
  until?: Date;
  count?: number;
}

const DAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6
};

export function parseRRuleString(rruleStr: string): ParsedRRule {
  // Strip "RRULE:" prefix if present
  const cleanStr = rruleStr.replace(/^RRULE:/i, '').trim();
  const parts = cleanStr.split(';');
  const result: ParsedRRule = {
    freq: 'DAILY',
    interval: 1
  };

  for (const part of parts) {
    const [key, value] = part.split('=');
    if (!key || !value) continue;

    const uKey = key.toUpperCase();
    if (uKey === 'FREQ') {
      result.freq = value.toUpperCase() as any;
    } else if (uKey === 'INTERVAL') {
      result.interval = Math.max(1, parseInt(value, 10) || 1);
    } else if (uKey === 'BYDAY') {
      result.byDay = value.split(',').map((d) => d.trim().toUpperCase());
    } else if (uKey === 'BYHOUR') {
      result.byHour = value.split(',').map((h) => parseInt(h, 10));
    } else if (uKey === 'BYMINUTE') {
      result.byMinute = value.split(',').map((m) => parseInt(m, 10));
    } else if (uKey === 'UNTIL') {
      result.until = new Date(value);
    } else if (uKey === 'COUNT') {
      result.count = parseInt(value, 10);
    }
  }

  return result;
}

/**
 * Check if a timestamp matches an RRULE in a specific timezone
 */
export function isRRuleActive(
  rruleStr: string,
  targetTimestamp: number,
  startTimestamp: number,
  timezone: string = 'UTC'
): boolean {
  if (targetTimestamp < startTimestamp) {
    return false;
  }

  const rule = parseRRuleString(rruleStr);
  const targetDate = new Date(targetTimestamp);

  if (rule.until && targetTimestamp > rule.until.getTime()) {
    return false;
  }

  // Convert target date into parts in the requested timezone
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });

  const parts = formatter.formatToParts(targetDate);
  let weekdayShort = '';
  let hour = 0;
  let minute = 0;

  for (const part of parts) {
    if (part.type === 'weekday') weekdayShort = part.value.toUpperCase().slice(0, 2);
    if (part.type === 'hour') {
      const parsedHour = parseInt(part.value, 10);
      hour = parsedHour === 24 ? 0 : parsedHour;
    }
    if (part.type === 'minute') minute = parseInt(part.value, 10);
  }

  // Check BYDAY
  if (rule.byDay && rule.byDay.length > 0) {
    if (!rule.byDay.includes(weekdayShort)) {
      return false;
    }
  }

  // Check BYHOUR
  if (rule.byHour && rule.byHour.length > 0) {
    if (!rule.byHour.includes(hour)) {
      return false;
    }
  }

  // Check BYMINUTE
  if (rule.byMinute && rule.byMinute.length > 0) {
    if (!rule.byMinute.includes(minute)) {
      return false;
    }
  }

  return true;
}
