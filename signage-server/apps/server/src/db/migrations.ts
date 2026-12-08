import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PgQueryResult<T = any> {
  rows: T[];
  rowCount: number | null;
}

export interface PgQueryable {
  query<T = any>(text: string, params?: any[]): Promise<PgQueryResult<T>>;
}

export interface PgClientLike extends PgQueryable {
  release(): void;
  on?(event: 'notification', listener: (msg: { channel: string; payload?: string }) => void): any;
  removeListener?(event: 'notification', listener: (msg: { channel: string; payload?: string }) => void): any;
}

export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

const currentDir = dirname(fileURLToPath(import.meta.url));

export function resolveMigrationsDir(customDir?: string): string {
  if (customDir) return customDir;
  const direct = resolve(currentDir, 'migrations');
  if (existsSync(direct)) return direct;
  const fromDist = resolve(currentDir, '../../src/db/migrations');
  if (existsSync(fromDist)) return fromDist;
  throw new Error(`Direktori migrasi SQL tidak ditemukan (dicari di ${direct} dan ${fromDist})`);
}

/**
 * S1-2: Menjalankan berkas migrasi SQL berurutan (0001_*, 0002_*, ...) secara atomik dan idempoten.
 * Mengembalikan daftar nama berkas migrasi yang baru diterapkan pada pemanggilan ini.
 */
export async function runPgMigrations(pool: PgPoolLike, migrationsDir?: string): Promise<string[]> {
  const dir = resolveMigrationsDir(migrationsDir);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  await pool.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      applied_at BIGINT NOT NULL
    )`
  );

  const existing = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  const appliedSet = new Set(existing.rows.map((r) => r.version));
  const newlyApplied: string[] = [];

  for (const file of files) {
    if (appliedSet.has(file)) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        [file, Date.now()]
      );
      await client.query('COMMIT');
      newlyApplied.push(file);
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // abaikan error rollback sekunder
      }
      throw err;
    } finally {
      client.release();
    }
  }

  return newlyApplied;
}
