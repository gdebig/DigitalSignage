import type { Database } from '../db/database.js';
import type { MediaItem } from '../db/types.js';
export declare class MediaService {
    private db;
    private mediaDir;
    constructor(db: Database, storageDir: string);
    private syncExistingFiles;
    saveUploadedBuffer(name: string, buffer: Buffer, mime: string): MediaItem;
    getAssetStream(media: MediaItem, rangeHeader?: string): {
        stream: NodeJS.ReadableStream;
        statusCode: number;
        headers: Record<string, string | number>;
    };
}
//# sourceMappingURL=service.d.ts.map