/**
 * Recurrence rule evaluation for signage schedules.
 * Supports standard RRULE subset: FREQ (DAILY, WEEKLY), INTERVAL, BYDAY (MO,TU,WE,TH,FR,SA,SU),
 * BYHOUR, BYMINUTE, UNTIL, COUNT.
 */
export interface ParsedRRule {
    freq: 'DAILY' | 'WEEKLY' | 'HOURLY';
    interval: number;
    byDay?: string[];
    byHour?: number[];
    byMinute?: number[];
    until?: Date;
    count?: number;
}
export declare function parseRRuleString(rruleStr: string): ParsedRRule;
/**
 * Check if a timestamp matches an RRULE in a specific timezone
 */
export declare function isRRuleActive(rruleStr: string, targetTimestamp: number, startTimestamp: number, timezone?: string): boolean;
//# sourceMappingURL=rrule.d.ts.map