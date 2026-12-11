import { z } from 'zod';
import * as constants from '@signage/protocol';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { resolveSecretEnvFiles, validateProductionSecrets } from '../security/secrets.js';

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
  // SV-08: default mengikat loopback (127.0.0.1); di Docker/LAN belakang proxy diatur eksplisit lewat env
  HOST: z.string().default('127.0.0.1'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().optional(),
  STORAGE_DIR: z.string().default(resolveDefaultStorageDir),
  COOKIE_SECRET: z.string().default('digital-signage-super-secure-cookie-secret-32-chars-min'),
  // SK1-1/SK1-7: Kunci simetris untuk enkripsi rahasia saat diam (TOTP secret & kunci penandatangan); mendukung SECRETS_KEY_FILE
  SECRETS_KEY: z.string().optional(),
  // DEC-008: Mode koneksi aman node <-> server (0 = izinkan LAN HTTP, 1 = wajib HTTPS + ROOT_CA_FINGERPRINT)
  SECURE_CONNECTION: z
    .preprocess(
      (v) => (typeof v === 'string' ? v.toLowerCase() === 'true' || v === '1' : Boolean(v)),
      z.boolean()
    )
    .default(false),
  ROOT_CA_FINGERPRINT: z.string().default(''),
  ADMIN_INITIAL_USERNAME: z.string().default('admin'),
  ADMIN_INITIAL_PASSWORD: z.string().default('Admin123456!'),
  RELEASE_SIGNING_KEY: z.string().optional(),
  // SK2-1 / SV-18: Kunci publik Ed25519 rilis saja (kunci privat disimpan luring)
  RELEASE_SIGNING_PUBLIC_KEY: z.string().optional(),
  // SV-08: Daftar IP/CIDR reverse proxy tepercaya (dipisah koma); kosong = nonaktif (jangan pernah true/*)
  TRUST_PROXY: z.string().optional().default(''),
  // SV-07: Daftar origin CORS eksplisit (dipisah koma); kosong = CORS nonaktif total
  CORS_ALLOWED_ORIGINS: z.string().optional().default(''),
  // SV-06: Origin CMS eksplisit (opsional, mis. https://signage.local) untuk pemeriksaan Origin/Referer
  CMS_ORIGIN: z.string().optional().default(''),
  // SV-06 / DEC-012: Opt-in cookie sesi non-Secure untuk LAN HTTP (berlaku bila NODE_ENV=development atau SECURE_CONNECTION=0; diabaikan saat SECURE_CONNECTION=1 / test)
  ALLOW_INSECURE_DEV_COOKIE: z
    .preprocess(
      (v) => (typeof v === 'string' ? v.trim().toLowerCase() === 'true' || v.trim() === '1' : Boolean(v)),
      z.boolean()
    )
    .default(false),
  // S2-1: Hapus cadangan "semua media" secara default; hanya aktif bila di-opt-in eksplisit
  MANIFEST_FALLBACK_ALL_MEDIA: z
    .preprocess(
      (v) => (typeof v === 'string' ? v.toLowerCase() === 'true' || v === '1' : Boolean(v)),
      z.boolean()
    )
    .default(false),
  // SK1-2 / SV-28 / SC-09: Rate limit API global & batas koneksi/payload WebSocket
  API_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(600),
  API_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  WS_MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().optional(),
  WS_MAX_CONNECTIONS_TOTAL: z.coerce.number().int().positive().default(500),
  WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(1024 * 1024),
  // SK1-3 / SC-04: Tanggal penghentian tanda tangan v1 (ISO-8601); bila terlampaui, hanya X-Sig-Ver: 2 yang diterima
  SIG_V1_DEPRECATION_DATE: z.string().optional()
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env?: NodeJS.ProcessEnv): Config {
  if (!env) {
    loadDotEnv();
  }
  // SV-14: muat rahasia dari berkas *_FILE (Docker secrets / /etc/signage/secrets/*)
  const resolvedEnv = resolveSecretEnvFiles(env ?? process.env);
  const parsed = envSchema.parse(resolvedEnv);
  // SV-14: tolak boot produksi bila menggunakan rahasia bawaan, lemah, atau penanda-tempat
  validateProductionSecrets(parsed);
  return parsed;
}

export { constants };
