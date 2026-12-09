import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const CI_WORKFLOW = join(ROOT_DIR, '.github/workflows/security-ci.yml');
const SBOM_SCRIPT = join(ROOT_DIR, 'scripts/generate-sbom.mjs');
const SECRET_SCAN_SCRIPT = join(ROOT_DIR, 'scripts/secret-scan.mjs');
const PKG_JSON = join(ROOT_DIR, 'package.json');
const K1_REPORT = join(ROOT_DIR, 'reports/k1.md');

describe('SK1-9 — CI Keamanan (SV-19: pnpm audit, Trivy, gitleaks, CycloneDX SBOM, SEC-T01..T29 & Gerbang K1)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('ships security CI workflow enforcing High/Critical failure for pnpm audit, Trivy, gitleaks, CycloneDX SBOM, and pnpm test:security', () => {
    expect(existsSync(CI_WORKFLOW)).toBe(true);
    const yml = readFileSync(CI_WORKFLOW, 'utf8');
    expect(yml).toContain('pnpm audit');
    expect(yml).toMatch(/--audit-level[= ]high/i);
    expect(yml).toMatch(/trivy/i);
    expect(yml).toMatch(/HIGH|CRITICAL/);
    expect(yml).toMatch(/gitleaks/i);
    expect(yml).toContain('generate-sbom.mjs');
    expect(yml).toContain('pnpm test:security');
  });

  it('generates a valid CycloneDX 1.5 JSON SBOM offline from pnpm-lock.yaml', () => {
    expect(existsSync(SBOM_SCRIPT)).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'signage-sbom-'));
    tempDirs.push(dir);
    const outFile = join(dir, 'sbom.cdx.json');

    execFileSync(process.execPath, [SBOM_SCRIPT, '--out', outFile], { cwd: ROOT_DIR, encoding: 'utf8' });
    const sbom = JSON.parse(readFileSync(outFile, 'utf8'));
    expect(sbom.bomFormat).toBe('CycloneDX');
    expect(sbom.specVersion).toBe('1.5');
    expect(Array.isArray(sbom.components)).toBe(true);
    expect(sbom.components.length).toBeGreaterThan(10);
    expect(sbom.components.some((c: any) => c.name === 'fastify')).toBe(true);
  });

  it('passes offline secret scan (zero leaked private keys/tokens) and wires full SEC-T01..T29 in test:security + Gate K1 report', () => {
    expect(existsSync(SECRET_SCAN_SCRIPT)).toBe(true);
    const scanOut = execFileSync(process.execPath, [SECRET_SCAN_SCRIPT], { cwd: ROOT_DIR, encoding: 'utf8' });
    expect(scanOut).toContain('OK');

    const pkg = JSON.parse(readFileSync(PKG_JSON, 'utf8'));
    const secScript = String(pkg.scripts['test:security'] || '');
    expect(secScript).toContain('security.test.ts');
    expect(secScript).toContain('auth-hardening.test.ts');
    expect(secScript).toContain('protocol-v12-request.test.ts');
    expect(secScript).toContain('token-pairing-v12.test.ts');
    expect(secScript).toContain('audit-security-alerts.test.ts');

    expect(existsSync(K1_REPORT)).toBe(true);
    const report = readFileSync(K1_REPORT, 'utf8');
    expect(report).toContain('SK1-1');
    expect(report).toContain('SK1-9');
    expect(report).toContain('SEC-T29');
  });
});
