/**
 * Clock Manager: Tracks offset between node local clock and authoritative server time.
 * Calculates midpoint of Round-Trip Time (RTT) to synchronize time precisely.
 */
export class ClockManager {
  private offsetMs = 0;
  private synchronized = false;

  updateFromServerTime(serverTimeMs: number, requestStartMs?: number, responseEndMs?: number) {
    if (requestStartMs !== undefined && responseEndMs !== undefined) {
      // Calculate network latency and RTT midpoint
      const rtt = responseEndMs - requestStartMs;
      const midpoint = requestStartMs + Math.floor(rtt / 2);
      this.offsetMs = serverTimeMs - midpoint;
    } else {
      this.offsetMs = serverTimeMs - Date.now();
    }
    this.synchronized = true;
  }

  getCorrectedTimeMs(): number {
    return Date.now() + this.offsetMs;
  }

  getCorrectedTimeSec(): number {
    return Math.floor(this.getCorrectedTimeMs() / 1000);
  }

  getOffsetMs(): number {
    return this.offsetMs;
  }

  isSynchronized(): boolean {
    return this.synchronized;
  }
}
