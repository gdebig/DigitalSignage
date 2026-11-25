/**
 * Clock Manager: Tracks offset between node local clock and authoritative server time.
 * Calculates midpoint of Round-Trip Time (RTT) to synchronize time precisely.
 */
export declare class ClockManager {
    private offsetMs;
    private synchronized;
    updateFromServerTime(serverTimeMs: number, requestStartMs?: number, responseEndMs?: number): void;
    getCorrectedTimeMs(): number;
    getCorrectedTimeSec(): number;
    getOffsetMs(): number;
    isSynchronized(): boolean;
}
//# sourceMappingURL=clock.d.ts.map