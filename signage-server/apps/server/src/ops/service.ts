import type { HealthzResponse } from '@signage/protocol';
import type { Repository } from '../db/repository.js';

export interface HealthCheckResult {
  statusCode: 200 | 503;
  body: HealthzResponse;
}

export class OpsService {
  constructor(private db: Repository) {}

  /**
   * SV-17 / SF-12 / SK0-6 / S0-7 / Q-16:
   * `/healthz` publik mengembalikan `{ status, timestamp, database }` tanpa membocorkan versi/jumlah layar/uptime,
   * serta mengembalikan status HTTP `503` (`status: 'fail'`, `database: 'down'`) bila repository tidak sehat.
   */
  getHealth(): HealthCheckResult {
    const timestamp = Date.now();
    let dbHealthy = false;
    try {
      dbHealthy = typeof this.db.isHealthy === 'function' ? this.db.isHealthy() : true;
      if (dbHealthy) {
        this.db.listScreens();
      }
    } catch {
      dbHealthy = false;
    }

    if (!dbHealthy) {
      return {
        statusCode: 503,
        body: {
          status: 'fail',
          timestamp,
          database: 'down'
        }
      };
    }

    return {
      statusCode: 200,
      body: {
        status: 'pass',
        timestamp,
        database: 'connected'
      }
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
