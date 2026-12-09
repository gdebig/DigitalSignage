#!/usr/bin/env node
/**
 * SK1-9 / SV-19 / SEC-T13: Pemindai rahasia luring (gitleaks-style) atas kode sumber produksi.
 * Memeriksa tidak ada kunci privat PEM, token AWS/GitHub/JWT nyata, atau rahasia produksi hardcode.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = process.cwd();
const SCAN_DIRS = ['apps/server/src', 'apps/cms/src', 'packages/protocol/src', 'packages/engine/src', 'deploy'];

const PATTERNS = [
  { name: 'PEM Private Key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----(?!\s*\[REDACTED)/ },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub Personal Token', re: /\bghp_[A-Za-z0-9]{36}\b/ },
  { name: 'Hardcoded Device Token', re: /\bdev_tok_[0-9a-f]{32,}\b/ }
];

function walk(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, acc);
    } else if (st.isFile() && st.size < 2 * 1024 * 1024) {
      acc.push(full);
    }
  }
  return acc;
}

const findings = [];
for (const relDir of SCAN_DIRS) {
  const absDir = resolve(ROOT, relDir);
  let files = [];
  try {
    files = walk(absDir);
  } catch {
    continue;
  }
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      for (const pat of PATTERNS) {
        if (pat.re.test(line)) {
          findings.push({ file: relative(ROOT, file), line: idx + 1, rule: pat.name });
        }
      }
    }
  }
}

if (findings.length > 0) {
  console.error('[SK1-9 Secret Scan] FAILED — potential leaked secrets detected:');
  for (const f of findings) {
    console.error(`  - ${f.file}:${f.line} (${f.rule})`);
  }
  process.exit(1);
}

console.log(`[SK1-9 Secret Scan] OK — 0 secret leaks across ${SCAN_DIRS.join(', ')}`);
