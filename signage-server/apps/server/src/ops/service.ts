import type { Database } from '../db/database.js';

export class OpsService {
  constructor(private db: Database) {}

  /**
   * SV-17 / SF-12 / SK0-6:
   * `/healthz` publik hanya mengembalikan `{ status, timestamp, database }` tanpa membocorkan versi/jumlah layar/uptime.
   */
  getHealth() {
    return {
      status: 'pass',
      timestamp: Date.now(),
      database: 'connected'
    };
  }

  getMetrics() {
    const screens = this.db.listScreens();
    const onlineScreens = screens.filter((s) => s.status === 'playing' || s.status === 'locked').length;
    const offlineScreens = screens.filter((s) => s.status === 'offline').length;
    const mem = process.memoryUsage();

    return {
      uptime_seconds: Math.floor(process.uptime()),
      screens_total: screens.length,
      screens_online: onlineScreens,
      screens_offline: offlineScreens,
      media_total: this.db.listMedia().length,
      events_total: this.db.listEvents().length,
      memory: {
        rss_bytes: mem.rss,
        heap_used_bytes: mem.heapUsed,
        heap_total_bytes: mem.heapTotal
      }
    };
  }
}
