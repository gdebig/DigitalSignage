/**
 * Clock Manager: Tracks offset between node local clock and authoritative server time.
 * Calculates midpoint of Round-Trip Time (RTT) to synchronize time precisely.
 */
export class ClockManager {
    offsetMs = 0;
    synchronized = false;
    updateFromServerTime(serverTimeMs, requestStartMs, responseEndMs) {
        if (requestStartMs !== undefined && responseEndMs !== undefined) {
            // Calculate network latency and RTT midpoint
            const rtt = responseEndMs - requestStartMs;
            const midpoint = requestStartMs + Math.floor(rtt / 2);
            this.offsetMs = serverTimeMs - midpoint;
        }
        else {
            this.offsetMs = serverTimeMs - Date.now();
        }
        this.synchronized = true;
    }
    getCorrectedTimeMs() {
        return Date.now() + this.offsetMs;
    }
    getCorrectedTimeSec() {
        return Math.floor(this.getCorrectedTimeMs() / 1000);
    }
    getOffsetMs() {
        return this.offsetMs;
    }
    isSynchronized() {
        return this.synchronized;
    }
}
//# sourceMappingURL=clock.js.map