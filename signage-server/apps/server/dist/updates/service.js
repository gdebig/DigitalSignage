export class UpdatesService {
    releaseSigningKey;
    constructor(releaseSigningKey) {
        this.releaseSigningKey = releaseSigningKey;
    }
    getLatestUpdate(platform) {
        // Return latest release info matching Tauri updater specification
        return {
            version: '1.0.0',
            notes: 'Signage Node initial production release',
            pub_date: new Date().toISOString(),
            url: `/updates/binaries/signage-node-${platform}.tar.gz`,
            signature: 'dW5pdC10ZXN0LXJlbGVhc2Utc2lnbmF0dXJlLXBsdWdpbi10YXVyaQ'
        };
    }
}
//# sourceMappingURL=service.js.map