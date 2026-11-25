import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Database } from '../db/database.js';
export declare function createDeviceAuthMiddleware(db: Database): (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
//# sourceMappingURL=middleware.d.ts.map