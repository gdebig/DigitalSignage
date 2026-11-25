export class OpsService {
    db;
    constructor(db) {
        this.db = db;
    }
    getHealth() {
        return {
            status: 'pass',
            version: '1.0.0',
            timestamp: Date.now(),
            uptime_s: Math.floor(process.uptime()),
            database: 'connected',
            screens_count: this.db.listScreens().length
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
//# sourceMappingURL=service.js.map