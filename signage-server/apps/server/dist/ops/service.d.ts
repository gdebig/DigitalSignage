import type { Database } from '../db/database.js';
export declare class OpsService {
    private db;
    constructor(db: Database);
    getHealth(): {
        status: string;
        version: string;
        timestamp: number;
        uptime_s: number;
        database: string;
        screens_count: number;
    };
    getMetrics(): {
        uptime_seconds: number;
        screens_total: number;
        screens_online: number;
        screens_offline: number;
        media_total: number;
        events_total: number;
        memory: {
            rss_bytes: number;
            heap_used_bytes: number;
            heap_total_bytes: number;
        };
    };
}
//# sourceMappingURL=service.d.ts.map