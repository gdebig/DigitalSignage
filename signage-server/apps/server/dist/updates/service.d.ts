import type { UpdatesResponse } from '@signage/protocol';
export declare class UpdatesService {
    private releaseSigningKey?;
    constructor(releaseSigningKey?: string | undefined);
    getLatestUpdate(platform: string): UpdatesResponse | null;
}
//# sourceMappingURL=service.d.ts.map