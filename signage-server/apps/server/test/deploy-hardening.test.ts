import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const DEPLOY_DIR = resolve(import.meta.dirname, '../../../deploy');
const COMPOSE_FILE = join(DEPLOY_DIR, 'compose.yaml');
const DOCKERFILE = join(DEPLOY_DIR, 'Dockerfile');
const SERVICE_FILE = join(DEPLOY_DIR, 'signage-server.service');
const BACKUP_SCRIPT = join(DEPLOY_DIR, 'backup.sh');
const RESTORE_SCRIPT = join(DEPLOY_DIR, 'restore.sh');
const HARDEN_HOST_SCRIPT = join(DEPLOY_DIR, 'harden-host.sh');

describe('SK1-8 — Hardening Deploy (Compose Non-Root/RO/CapDrop, Systemd Sandbox, Backup Terenkripsi, & Host Hardening)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('hardens Dockerfile and compose.yaml with non-root user 10001, read_only, cap_drop ALL, no-new-privileges, internal core network, and audit role init', () => {
    const dockerfile = readFileSync(DOCKERFILE, 'utf8');
    expect(dockerfile).toMatch(/USER\s+10001:10001/);

    const compose = readFileSync(COMPOSE_FILE, 'utf8');
    expect(compose).toContain('user: "10001:10001"');
    expect(compose).toContain('read_only: true');
    expect(compose).toContain('cap_drop:');
    expect(compose).toContain('- ALL');
    expect(compose).toContain('no-new-privileges:true');
    expect(compose).toContain('internal: true');
    expect(compose).toContain('pg-audit-role.sql');
  });

  it('hardens deploy/signage-server.service with full systemd sandbox directives and passes systemd-analyze verify', () => {
    const unit = readFileSync(SERVICE_FILE, 'utf8');
    expect(unit).toContain('PrivateDevices=true');
    expect(unit).toContain('ProtectKernelLogs=true');
    expect(unit).toContain('LockPersonality=true');
    expect(unit).toContain('RestrictNamespaces=true');
    expect(unit).toContain('RestrictSUIDSGID=true');
    expect(unit).toContain('CapabilityBoundingSet=');
    expect(unit).toContain('SystemCallArchitectures=native');

    execFileSync('systemd-analyze', ['verify', SERVICE_FILE], { stdio: 'pipe' });
  });

  it('performs real encrypted backup (.sql.gz.enc + .sha256, 0600) and verified restore decryption round-trip, rejecting wrong key', () => {
    execFileSync('bash', ['-n', BACKUP_SCRIPT]);
    execFileSync('bash', ['-n', RESTORE_SCRIPT]);

    const dir = mkdtempSync(join(tmpdir(), 'signage-sk1-8-bak-'));
    tempDirs.push(dir);
    const keyFile = join(dir, 'backup.key');
    const wrongKeyFile = join(dir, 'wrong.key');
    const sampleSql = join(dir, 'sample.sql');
    const outDir = join(dir, 'backups');

    writeFileSync(keyFile, 'sk1-8-super-secret-backup-encryption-passphrase-2026\n', { mode: 0o600 });
    writeFileSync(wrongKeyFile, 'wrong-passphrase-must-fail-decryption\n', { mode: 0o600 });
    writeFileSync(sampleSql, '-- Digital Signage SQL dump\nSELECT 42;\n');

    const backupOut = execFileSync(
      'bash',
      [BACKUP_SCRIPT, '--input-file', sampleSql, '--backup-dir', outDir, '--encrypt-key-file', keyFile],
      { encoding: 'utf8' }
    );
    expect(backupOut).toContain('.sql.gz.enc');

    const match = backupOut.match(/([^\s]+\.sql\.gz\.enc)/);
    expect(match).toBeTruthy();
    const encFile = match![1];
    expect(existsSync(encFile)).toBe(true);
    expect(existsSync(`${encFile}.sha256`)).toBe(true);
    expect(statSync(encFile).mode & 0o777).toBe(0o600);

    // Pastikan isi berkas terenkripsi bukan SQL plaintext
    const rawEnc = readFileSync(encFile).toString('latin1');
    expect(rawEnc).not.toContain('SELECT 42');

    // Restore --dry-run dengan kunci benar -> SUKSES (validasi sha256 + dekripsi + gzip -t)
    const restoreOk = execFileSync(
      'bash',
      [RESTORE_SCRIPT, '--mode', 'bare-metal', '--decrypt-key-file', keyFile, '--yes', '--dry-run', encFile],
      { encoding: 'utf8' }
    );
    expect(restoreOk).toContain('DRY-RUN');

    // Restore dengan kunci salah -> WAJIB GAGAL
    expect(() =>
      execFileSync(
        'bash',
        [RESTORE_SCRIPT, '--mode', 'bare-metal', '--decrypt-key-file', wrongKeyFile, '--yes', '--dry-run', encFile],
        { stdio: 'pipe' }
      )
    ).toThrow();
  });

  it('ships deploy/harden-host.sh covering SSH, firewall, fail2ban, and unattended-upgrades (bash -n & --dry-run)', () => {
    expect(existsSync(HARDEN_HOST_SCRIPT)).toBe(true);
    execFileSync('bash', ['-n', HARDEN_HOST_SCRIPT]);

    const dryOut = execFileSync(
      'bash',
      [HARDEN_HOST_SCRIPT, '--admin-subnet', '10.10.0.0/24', '--signage-vlan', '10.20.0.0/24', '--dry-run'],
      { encoding: 'utf8' }
    );
    expect(dryOut).toContain('PasswordAuthentication no');
    expect(dryOut).toContain('PermitRootLogin no');
    expect(dryOut).toContain('443');
    expect(dryOut).toContain('fail2ban');
    expect(dryOut).toContain('unattended-upgrades');
  });
});
