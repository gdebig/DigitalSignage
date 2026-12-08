import { describe, it, expect } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { JsonRepository } from '../src/db/json-repository.js';
import { Database } from '../src/db/database.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config/index.js';
import { runRepositoryContractSuite } from './helpers/repository-contract.js';

const SRC_ROOT = resolve(import.meta.dirname, '../src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

runRepositoryContractSuite('JsonRepository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signage-repo-contract-'));
  const repo = new JsonRepository(dir, { debounceMs: 50 });
  return {
    repo,
    cleanup: () => {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
});

describe('S1-1 — Arsitektur & Injeksi Antarmuka Repository', () => {
  it('menjaga Database sebagai alias kompatibilitas mundur dari JsonRepository', () => {
    expect(Database).toBe(JsonRepository);
  });

  it('tidak memiliki import langsung Database konkret di app.ts maupun seluruh service/middleware', () => {
    const tsFiles = collectTsFiles(SRC_ROOT);
    const violations: string[] = [];

    for (const file of tsFiles) {
      if (file.endsWith('/db/database.ts')) continue;
      const content = readFileSync(file, 'utf8');
      if (/from\s+['"][^'"]*\/db\/database(?:\.js)?['"]/.test(content)) {
        violations.push(`${file}: mengimpor db/database.js`);
      }
      if (/\bnew\s+Database\s*\(/.test(content)) {
        violations.push(`${file}: menginstansiasi new Database()`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('mendukung injeksi Repository pada buildApp(config, { repository })', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'signage-repo-inject-'));
    const injectedRepo = new JsonRepository(dir, { debounceMs: 50 });
    try {
      const config = loadConfig({
        PORT: '0',
        STORAGE_DIR: dir,
        COOKIE_SECRET: 's1-1-test-cookie-secret-minimum-32-chars'
      });
      const app = buildApp(config, { repository: injectedRepo });
      await app.ready();

      expect((app as any).db).toBe(injectedRepo);
      const res = await app.inject({ method: 'GET', url: '/healthz' });
      expect(res.statusCode).toBe(200);
      expect(res.json().database).toBe('connected');

      (app as any).realtimeService.close();
      await app.close();
    } finally {
      injectedRepo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
