import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { loadConfig } from '../src/config/index.js';

const DEPLOY_DIR = resolve(import.meta.dirname, '../../../deploy');
const COMPOSE_FILE = join(DEPLOY_DIR, 'compose.yaml');
const DOCKERFILE = join(DEPLOY_DIR, 'Dockerfile');
const SERVICE_FILE = join(DEPLOY_DIR, 'signage-server.service');
const FINGERPRINT_SCRIPT = join(DEPLOY_DIR, 'show-ca-fingerprint.sh');
const INSTALL_SCRIPT = join(DEPLOY_DIR, 'install.sh');
const RESTORE_SCRIPT = join(DEPLOY_DIR, 'restore.sh');
const BACKUP_SCRIPT = join(DEPLOY_DIR, 'backup.sh');
const DEPLOY_ENV_EXAMPLE = join(DEPLOY_DIR, '.env.example');

describe('S1-6 — Konfigurasi Produksi, Compose, Systemd & Skrip Deploy', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('deploy/compose.yaml valid tanpa duplikasi key (storage_media) dan tanpa sandi hardcode', () => {
    const raw = readFileSync(COMPOSE_FILE, 'utf8');

    // Tidak boleh ada sandi hardcode di compose.yaml
    expect(raw).not.toContain('signage_secret_pwd');
    expect(raw).not.toContain('Admin123456!');
    expect(raw).toContain('POSTGRES_PASSWORD');
    expect(raw).toContain('COOKIE_SECRET');
    expect(raw).toContain('ROOT_CA_FINGERPRINT');

    // Pastikan tidak ada duplikasi kunci `storage_media:` di blok `volumes:`
    const volumesIdx = raw.lastIndexOf('\nvolumes:');
    expect(volumesIdx).toBeGreaterThan(-1);
    const volumesSection = raw.slice(volumesIdx);
    const storageMediaMatches = volumesSection.match(/^\s+storage_media:/gm) ?? [];
    expect(storageMediaMatches).toHaveLength(1);

    // Validasi juga dengan PyYAML (deteksi duplicate mapping keys) bila tersedia atau parser sederhana
    const pyCheck = execFileSync(
      'python3',
      [
        '-c',
        `
import sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
seen_top = set()
seen_volumes = set()
in_volumes = False
for ln in lines:
    if not ln.strip() or ln.strip().startswith('#'):
        continue
    if not ln.startswith(' ') and ln.endswith(':'):
        key = ln[:-1].strip()
        assert key not in seen_top, f"Duplicate top-level key: {key}"
        seen_top.add(key)
        in_volumes = (key == 'volumes')
    elif in_volumes and ln.startswith('  ') and not ln.startswith('   '):
        vkey = ln.strip().split(':')[0]
        assert vkey not in seen_volumes, f"Duplicate volume key: {vkey}"
        seen_volumes.add(vkey)
print("OK", sorted(seen_volumes))
`,
        COMPOSE_FILE
      ],
      { encoding: 'utf8' }
    );
    expect(pyCheck).toContain('OK');

    // Dockerfile menyalin berkas migrasi SQL ke image runner
    const dockerfile = readFileSync(DOCKERFILE, 'utf8');
    expect(dockerfile).toContain('migrations');

    // deploy/.env.example mencantumkan POSTGRES_PASSWORD & TRUST_PROXY
    const envEx = readFileSync(DEPLOY_ENV_EXAMPLE, 'utf8');
    expect(envEx).toContain('POSTGRES_PASSWORD=');
    expect(envEx).toContain('ROOT_CA_FINGERPRINT=');
  });

  it('menolak start produksi bila COOKIE_SECRET, ADMIN_INITIAL_PASSWORD, ROOT_CA_FINGERPRINT, atau DATABASE_URL memakai nilai bawaan', () => {
    const validEnv = {
      NODE_ENV: 'production',
      COOKIE_SECRET: '9f4a8c2d7e1b6039a5f2d8c4e7b1093a6f2e8c4d1b7a9035c2e6f8a1d4b7c092',
      ADMIN_INITIAL_PASSWORD: 'Str0ng!Signage#ProdPass2026',
      ROOT_CA_FINGERPRINT: 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff'
    };

    // Valid penuh -> lolos
    expect(() =>
      loadConfig({ ...validEnv, DATABASE_URL: 'postgres://signage:Str0ngPgPass_2026!@db:5432/signagedb' })
    ).not.toThrow();

    // Sandi DB bawaan di DATABASE_URL -> ditolak di produksi
    expect(() =>
      loadConfig({ ...validEnv, DATABASE_URL: 'postgres://signage:signage_secret_pwd@db:5432/signagedb' })
    ).toThrow(/DATABASE_URL/);

    // Cookie secret bawaan -> ditolak
    expect(() =>
      loadConfig({
        ...validEnv,
        COOKIE_SECRET: 'change-this-to-a-secure-random-32-chars-string-in-production'
      })
    ).toThrow(/COOKIE_SECRET/);

    // Admin password bawaan -> ditolak
    expect(() => loadConfig({ ...validEnv, ADMIN_INITIAL_PASSWORD: 'Admin123456!' })).toThrow(
      /ADMIN_INITIAL_PASSWORD/
    );
  });

  it('deploy/show-ca-fingerprint.sh menghitung sidik jari SHA-256 64-hex dari sertifikat Caddy X.509 nyata', () => {
    execFileSync('bash', ['-n', FINGERPRINT_SCRIPT]);

    const dir = mkdtempSync(join(tmpdir(), 'signage-s16-cert-'));
    tempDirs.push(dir);
    const keyPath = join(dir, 'root.key');
    const crtPath = join(dir, 'root.crt');

    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      crtPath,
      '-days',
      '1',
      '-subj',
      '/CN=SignageTestCA'
    ], { stdio: 'ignore' });

    const expectedFp = execFileSync('openssl', ['x509', '-noout', '-fingerprint', '-sha256', '-in', crtPath], {
      encoding: 'utf8'
    })
      .replace(/^.*=/, '')
      .replace(/:/g, '')
      .trim()
      .toLowerCase();

    const output = execFileSync('bash', [FINGERPRINT_SCRIPT, '--cert', crtPath, '--raw'], {
      encoding: 'utf8'
    }).trim();

    expect(output).toMatch(/^[0-9a-f]{64}$/);
    expect(output).toBe(expectedFp);
  });

  it('deploy/signage-server.service ada, memenuhi hardening & restart otomatis, dan lulus systemd-analyze verify', () => {
    expect(existsSync(SERVICE_FILE)).toBe(true);
    const content = readFileSync(SERVICE_FILE, 'utf8');
    expect(content).toContain('After=network.target postgresql.service');
    expect(content).toContain('UMask=0077');
    expect(content).toContain('NoNewPrivileges=true');
    expect(content).toContain('ProtectSystem=strict');
    expect(content).toContain('Restart=on-failure');
    expect(content).toContain('WantedBy=multi-user.target');
    expect(content).toContain('dist/index.js');

    // Validasi sintaks unit systemd
    const verifyOut = execFileSync('systemd-analyze', ['verify', SERVICE_FILE], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    expect(verifyOut).toBeDefined();
  });

  it('install.sh mendukung --mode bare-metal & --mode docker (--dry-run), serta restore.sh memvalidasi arsip .sql.gz', () => {
    for (const script of [INSTALL_SCRIPT, RESTORE_SCRIPT, BACKUP_SCRIPT]) {
      execFileSync('bash', ['-n', script]);
    }

    const bareOut = execFileSync('bash', [INSTALL_SCRIPT, '--mode', 'bare-metal', '--dry-run'], {
      encoding: 'utf8'
    });
    expect(bareOut).toContain('bare-metal');
    expect(bareOut).toContain('signage-server.service');

    const dockerOut = execFileSync('bash', [INSTALL_SCRIPT, '--mode', 'docker', '--dry-run'], {
      encoding: 'utf8'
    });
    expect(dockerOut).toContain('docker');

    const dir = mkdtempSync(join(tmpdir(), 'signage-s16-restore-'));
    tempDirs.push(dir);
    const validGz = join(dir, 'backup.sql.gz');
    writeFileSync(validGz, gzipSync(Buffer.from('-- valid sql dump\nSELECT 1;\n')));

    const restoreOut = execFileSync('bash', [RESTORE_SCRIPT, '--mode', 'bare-metal', '--yes', '--dry-run', validGz], {
      encoding: 'utf8'
    });
    expect(restoreOut).toContain('DRY-RUN');

    // Arsip rusak wajib ditolak sebelum menyentuh DB
    const corruptGz = join(dir, 'corrupt.sql.gz');
    writeFileSync(corruptGz, Buffer.from('not-a-valid-gzip-stream'));
    expect(() =>
      execFileSync('bash', [RESTORE_SCRIPT, '--mode', 'bare-metal', '--yes', '--dry-run', corruptGz], {
        stdio: 'pipe'
      })
    ).toThrow();
  });
});
