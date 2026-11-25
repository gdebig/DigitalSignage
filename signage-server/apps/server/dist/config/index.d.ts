import { z } from 'zod';
import * as constants from '@signage/protocol';
declare const envSchema: z.ZodObject<{
    PORT: z.ZodDefault<z.ZodNumber>;
    HOST: z.ZodDefault<z.ZodString>;
    NODE_ENV: z.ZodDefault<z.ZodEnum<["development", "production", "test"]>>;
    DATABASE_URL: z.ZodOptional<z.ZodString>;
    STORAGE_DIR: z.ZodDefault<z.ZodString>;
    COOKIE_SECRET: z.ZodDefault<z.ZodString>;
    ROOT_CA_FINGERPRINT: z.ZodDefault<z.ZodString>;
    ADMIN_INITIAL_USERNAME: z.ZodDefault<z.ZodString>;
    ADMIN_INITIAL_PASSWORD: z.ZodDefault<z.ZodString>;
    RELEASE_SIGNING_KEY: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    STORAGE_DIR: string;
    PORT: number;
    HOST: string;
    NODE_ENV: "development" | "production" | "test";
    COOKIE_SECRET: string;
    ROOT_CA_FINGERPRINT: string;
    ADMIN_INITIAL_USERNAME: string;
    ADMIN_INITIAL_PASSWORD: string;
    DATABASE_URL?: string | undefined;
    RELEASE_SIGNING_KEY?: string | undefined;
}, {
    STORAGE_DIR?: string | undefined;
    PORT?: number | undefined;
    HOST?: string | undefined;
    NODE_ENV?: "development" | "production" | "test" | undefined;
    DATABASE_URL?: string | undefined;
    COOKIE_SECRET?: string | undefined;
    ROOT_CA_FINGERPRINT?: string | undefined;
    ADMIN_INITIAL_USERNAME?: string | undefined;
    ADMIN_INITIAL_PASSWORD?: string | undefined;
    RELEASE_SIGNING_KEY?: string | undefined;
}>;
export type Config = z.infer<typeof envSchema>;
export declare function loadConfig(env?: NodeJS.ProcessEnv): Config;
export { constants };
//# sourceMappingURL=index.d.ts.map