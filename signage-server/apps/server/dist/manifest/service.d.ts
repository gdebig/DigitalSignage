import { type Manifest } from '@signage/protocol';
import type { Database } from '../db/database.js';
import type { KeyService } from '../keys/service.js';
import type { Screen } from '../db/types.js';
export declare class ManifestService {
    private db;
    private keyService;
    private manifestCache;
    constructor(db: Database, keyService: KeyService);
    buildManifestForScreen(screen: Screen): Manifest;
    getManifestForScreen(screenId: string): {
        manifest: Manifest;
        etag: string;
    };
    invalidateManifest(screenId: string): Manifest;
}
//# sourceMappingURL=service.d.ts.map