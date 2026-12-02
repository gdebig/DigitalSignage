import { execSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

/**
 * Lightweight static lint & security hygiene gate for signage-server (zero external deps).
 * Checks: TypeScript strict check + no debugger statements + no merge conflict markers.
 * Note: ESLint 9 flat config adoption is tracked in docs/OPEN_QUESTIONS.md (Q-12).
 */
const ROOT = process.cwd();
const TARGET_DIRS = ['apps/server/src', 'apps/cms/src', 'packages/protocol/src', 'packages/engine/src'];
const ERRORS = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
    } else if (['.ts', '.tsx'].includes(extname(entry))) {
      const content = readFileSync(full, 'utf-8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/^\s*debugger;?\s*$/.test(line)) {
          ERRORS.push(`${full}:${idx + 1}: forbidden 'debugger' statement`);
        }
        if (/^(<{7}|={7}|>{7})/.test(line)) {
          ERRORS.push(`${full}:${idx + 1}: unresolved git merge conflict marker`);
        }
      });
    }
  }
}

for (const rel of TARGET_DIRS) {
  walk(join(ROOT, rel));
}

if (ERRORS.length > 0) {
  for (const err of ERRORS) console.error(err);
  process.exit(1);
}

execSync('pnpm -r exec tsc --noEmit', { stdio: 'inherit', cwd: ROOT });
console.log('[lint] signage-server static & TypeScript checks passed.');
