import { existsSync, mkdirSync, writeFileSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hashSha256Hex } from '@signage/protocol';
export class MediaService {
    db;
    mediaDir;
    constructor(db, storageDir) {
        this.db = db;
        this.mediaDir = join(storageDir, 'media');
        if (!existsSync(this.mediaDir)) {
            mkdirSync(this.mediaDir, { recursive: true });
        }
        this.syncExistingFiles();
    }
    syncExistingFiles() {
        if (!existsSync(this.mediaDir))
            return;
        try {
            const files = readdirSync(this.mediaDir);
            for (const file of files) {
                const fullPath = join(this.mediaDir, file);
                const stat = statSync(fullPath);
                if (!stat.isFile())
                    continue;
                const sha256 = file.includes('.') ? file.split('.')[0] : file;
                // Check if already in db
                const exists = this.db.getMediaById(sha256);
                if (!exists) {
                    const ext = file.includes('.') ? file.split('.').pop()?.toLowerCase() : 'bin';
                    const isVideo = ext === 'mp4' || ext === 'webm' || ext === 'mov';
                    const isImage = ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'webp';
                    const mime = isVideo ? `video/${ext}` : isImage ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'application/octet-stream';
                    const item = {
                        id: `med-${sha256.slice(0, 8)}`,
                        name: `Media (${file})`,
                        type: isVideo ? 'video' : isImage ? 'image' : 'doc',
                        mime,
                        size: stat.size,
                        sha256,
                        path: fullPath,
                        meta: { originalName: file },
                        created_at: stat.birthtimeMs || Date.now()
                    };
                    this.db.saveMedia(item);
                }
            }
        }
        catch (err) {
            console.warn('Failed to sync existing media files:', err);
        }
    }
    saveUploadedBuffer(name, buffer, mime) {
        const id = `med-${randomUUID().slice(0, 8)}`;
        const sha256 = hashSha256Hex(buffer);
        const ext = name.includes('.') ? name.split('.').pop() : 'bin';
        const filename = `${sha256}.${ext}`;
        const filePath = join(this.mediaDir, filename);
        writeFileSync(filePath, buffer);
        const type = mime.startsWith('video/')
            ? 'video'
            : mime.startsWith('image/')
                ? 'image'
                : 'doc';
        const mediaItem = {
            id,
            name,
            type,
            mime,
            size: buffer.length,
            sha256,
            path: filePath,
            meta: {
                originalName: name
            },
            created_at: Date.now()
        };
        this.db.saveMedia(mediaItem);
        return mediaItem;
    }
    getAssetStream(media, rangeHeader) {
        let filePath = media.path;
        if (!existsSync(filePath)) {
            const filename = media.path.includes('/') ? media.path.split('/').pop() : media.path;
            const inMediaDir = join(this.mediaDir, filename);
            if (existsSync(inMediaDir)) {
                filePath = inMediaDir;
            }
            else {
                const bySha = join(this.mediaDir, `${media.sha256}.mp4`);
                if (existsSync(bySha))
                    filePath = bySha;
            }
        }
        const stat = statSync(filePath);
        const fileSize = stat.size;
        const etag = `"${media.sha256}"`;
        if (rangeHeader) {
            const parts = rangeHeader.replace(/bytes=/, '').split('-');
            const start = parseInt(parts[0], 10);
            const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
            if (start >= fileSize || end >= fileSize) {
                return {
                    stream: createReadStream(filePath),
                    statusCode: 416,
                    headers: {
                        'Content-Range': `bytes */${fileSize}`,
                        ETag: etag
                    }
                };
            }
            const chunksize = end - start + 1;
            const fileStream = createReadStream(filePath, { start, end });
            return {
                stream: fileStream,
                statusCode: 206,
                headers: {
                    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                    'Accept-Ranges': 'bytes',
                    'Content-Length': chunksize,
                    'Content-Type': media.mime,
                    ETag: etag
                }
            };
        }
        return {
            stream: createReadStream(filePath),
            statusCode: 200,
            headers: {
                'Content-Length': fileSize,
                'Content-Type': media.mime,
                'Accept-Ranges': 'bytes',
                ETag: etag
            }
        };
    }
}
//# sourceMappingURL=service.js.map