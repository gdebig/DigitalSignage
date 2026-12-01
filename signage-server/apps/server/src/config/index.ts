import { z } from 'zod';
import * as constants from '@signage/protocol';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const currentDir = dirname(fileURLToPath(import.meta.url));

/**
 * Zero-dependency .env file loader for fresh bare-metal / PM2 deployments.
 * Loads KEY=VALUE pairs into process.env only when not already explicitly defined.
 */
export function loadDotEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(currentDir, '../../../../.env'),
    resolve(currentDir, '../../../../deploy/.env')
  ];

  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    try {
      const content = readFileSync(envPath, 'utf-8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (key && process.env[key] === undefined && val !== '') {
          process.env[key] = val;
        }
      }
      break;
    } catch {
      // Ignore unreadable .env file and proceed with environment defaults
    }
  }
}

function resolveDefaultStorageDir(): string {
  if (process.env.STORAGE_DIR) {
    return process.env.STORAGE_DIR;
  }
  // Try 4 levels up from config dir (apps/server/src/config or apps/server/dist/config -> signage-server)
  const candServer = resolve(currentDir, '../../../../data');
  if (existsSync(candServer)) {
    return candServer;
  }
  const candCwdServer = resolve(process.cwd(), 'signage-server/data');
  if (existsSync(candCwdServer)) {
    return candCwdServer;
  }
  return resolve(process.cwd(), 'data');
}

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().optional(),
  STORAGE_DIR: z.string().default(resolveDefaultStorageDir),
  COOKIE_SECRET: z.string().default('digital-signage-super-secure-cookie-secret-32-chars-min'),
  ROOT_CA_FINGERPRINT: z.string().default('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'),
  ADMIN_INITIAL_USERNAME: z.string().default('admin'),
  ADMIN_INITIAL_PASSWORD: z.string().default('Admin123456!'),
  RELEASE_SIGNING_KEY: z.string().optional()
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env?: NodeJS.ProcessEnv): Config {
  if (!env) {
    loadDotEnv();
  }
  return envSchema.parse(env ?? process.env);
}

export { constants };
