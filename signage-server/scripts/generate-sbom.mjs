#!/usr/bin/env node
/**
 * SK1-9 / SV-19: Generator SBOM CycloneDX 1.5 JSON luring dari `pnpm-lock.yaml`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
let outPath = resolve(process.cwd(), 'reports/sbom.cdx.json');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) {
    outPath = resolve(args[i + 1]);
    i++;
  }
}

const lockPath = resolve(process.cwd(), 'pnpm-lock.yaml');
const lockRaw = readFileSync(lockPath, 'utf8');

const components = [];
const seen = new Set();
let inPackages = false;

for (const line of lockRaw.split(/\r?\n/)) {
  if (/^packages:\s*$/.test(line)) {
    inPackages = true;
    continue;
  }
  if (inPackages && /^[a-zA-Z0-9_-]+:\s*$/.test(line)) {
    inPackages = false;
    continue;
  }
  if (!inPackages) continue;

  // Cocokkan entri paket pnpm v9 (`  fastify@5.x.x:` atau `  '@fastify/cookie@11.x.x':`)
  const m = /^\s{2}['"]?(@?[^@'":\s][^'":\s]*?)@([^('":\s]+)/.exec(line);
  if (!m) continue;
  const name = m[1];
  const version = m[2];
  const key = `${name}@${version}`;
  if (seen.has(key)) continue;
  seen.add(key);

  const purlName = name.startsWith('@') ? name.replace('@', '%40') : name;
  components.push({
    type: 'library',
    name,
    version,
    purl: `pkg:npm/${purlName}@${version}`
  });
}

components.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${randomUUID()}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    component: {
      type: 'application',
      name: 'signage-server',
      version: '1.0.0'
    }
  },
  components
};

writeFileSync(outPath, JSON.stringify(bom, null, 2) + '\n', 'utf8');
console.log(`[SK1-9 SBOM] OK — ${components.length} components written to ${outPath}`);
