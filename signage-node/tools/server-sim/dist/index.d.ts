import Fastify from 'fastify';
export interface SimOptions {
    port?: number;
    mode?: 'normal' | 'bad_signature' | 'clock_skew' | 'block_ws';
}
export declare function createServerSim(options?: SimOptions): {
    app: Fastify.FastifyInstance<import("http").Server<typeof import("http").IncomingMessage, typeof import("http").ServerResponse>, import("http").IncomingMessage, import("http").ServerResponse<import("http").IncomingMessage>, Fastify.FastifyBaseLogger, Fastify.FastifyTypeProviderDefault> & PromiseLike<Fastify.FastifyInstance<import("http").Server<typeof import("http").IncomingMessage, typeof import("http").ServerResponse>, import("http").IncomingMessage, import("http").ServerResponse<import("http").IncomingMessage>, Fastify.FastifyBaseLogger, Fastify.FastifyTypeProviderDefault>>;
    validPublicKeyPem: string;
    setManifestVersion: (v: string) => void;
    sendTestCommand: (wsClient: any, cmd: string, params?: Record<string, any>) => void;
};
//# sourceMappingURL=index.d.ts.map