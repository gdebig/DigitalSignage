import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const DEPLOY_DIR = fileURLToPath(new URL('../deploy/linux', import.meta.url));
const SERVICE_FILE = resolve(DEPLOY_DIR, 'signage-node.service');
const KIOSK_SCRIPT = resolve(DEPLOY_DIR, 'signage-kiosk.sh');
const DESKTOP_FILE = resolve(DEPLOY_DIR, 'signage-kiosk.desktop');
const ENV_EXAMPLE = resolve(DEPLOY_DIR, 'node.env.example');
const FALLBACK_HTML = resolve(DEPLOY_DIR, 'fallback.html');
const INSTALL_SCRIPT = resolve(DEPLOY_DIR, 'install-autostart.sh');

function commandExists(cmd: string): boolean {
  const res = spawnSync('which', [cmd], { encoding: 'utf8' });
  return res.status === 0;
}

describe('N0-5 — Linux Deploy Artifacts (deploy/linux/)', () => {
  it('provides all required deploy/linux files with executable permissions on shell scripts', () => {
    for (const file of [
      SERVICE_FILE,
      KIOSK_SCRIPT,
      DESKTOP_FILE,
      ENV_EXAMPLE,
      FALLBACK_HTML,
      INSTALL_SCRIPT
    ]) {
      expect(existsSync(file), `Expected ${file} to exist`).toBe(true);
    }

    for (const script of [KIOSK_SCRIPT, INSTALL_SCRIPT]) {
      const mode = statSync(script).mode;
      expect(mode & 0o111, `Expected ${script} to be executable`).not.toBe(0);
    }
  });

  it('defines signage-node.service matching Lampiran A without network-online.target and passes systemd-analyze verify', () => {
    const content = readFileSync(SERVICE_FILE, 'utf8');

    // Must NOT block boot on network-online.target
    expect(content).not.toMatch(/^(After|Wants|Requires)=.*network-online\.target/m);
    expect(content).toContain('After=local-fs.target network.target');
    expect(content).toContain('StartLimitIntervalSec=0');
    expect(content).toContain('User=signage');
    expect(content).toContain('Group=signage');
    expect(content).toContain('WorkingDirectory=/opt/signage/signage-node');
    expect(content).toContain('EnvironmentFile=-/etc/signage/node.env');
    expect(content).toContain('Type=notify');
    expect(content).toContain('NotifyAccess=main');
    expect(content).toContain('ExecStart=/usr/bin/node apps/host/dist/index.js');
    expect(content).toContain('Restart=always');
    expect(content).toContain('StateDirectory=signage');
    expect(content).toContain('StateDirectoryMode=0700');
    expect(content).toContain('NoNewPrivileges=true');
    expect(content).toContain('ProtectSystem=strict');
    expect(content).toMatch(/ProtectHome=(true|read-only)/);
    expect(content).toContain('PrivateTmp=true');
    expect(content).toContain('ReadWritePaths=/var/lib/signage');
    expect(content).toContain('WantedBy=multi-user.target');

    // Run systemd-analyze verify (unit syntax & directives) when available on Linux
    if (commandExists('systemd-analyze')) {
      const res = spawnSync('systemd-analyze', ['verify', SERVICE_FILE], {
        encoding: 'utf8'
      });
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
      // Filter out only host-specific warnings when /opt/signage or user signage isn't created on dev workstation
      const fatalSyntaxLines = combined
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .filter(
          (line) =>
            !line.includes('Command /usr/bin/pnpm is not executable') &&
            !line.includes('No such file or directory') &&
            !line.includes('not found') &&
            !line.includes('Failed to create') &&
            !line.includes('Permission denied')
        );
      expect(fatalSyntaxLines).toEqual([]);
    }
  });

  it('provides valid signage-kiosk.sh matching Lampiran B + SDD §10.6 with loopback URL, health wait, Singleton cleanup, and escalating recovery', () => {
    const content = readFileSync(KIOSK_SCRIPT, 'utf8');

    // Bash syntax check
    execFileSync('bash', ['-n', KIOSK_SCRIPT]);
    if (commandExists('shellcheck')) {
      execFileSync('shellcheck', [KIOSK_SCRIPT]);
    }

    expect(content).toContain('http://127.0.0.1:5174/');
    expect(content).toContain('/__health');
    expect(content).toContain('Singleton*');
    expect(content).toContain('exited_cleanly');
    expect(content).toContain('exit_type');
    expect(content).toContain('--kiosk');
    expect(content).toContain('--noerrdialogs');
    expect(content).toContain('--disable-infobars');
    expect(content).toContain('--no-first-run');
    expect(content).toContain('--disable-session-crashed-bubble');
    expect(content).toContain('--autoplay-policy=no-user-gesture-required');
    expect(content).toContain('--check-for-update-interval=31536000');
    expect(content).toContain('--password-store=basic');
    expect(content).toContain('--user-data-dir=');
    // Escalating recovery: 3x service restart, 5x controlled reboot with 10-minute guard, SIGTERM exit
    expect(content).toContain('systemctl restart signage-node');
    expect(content).toContain('systemctl reboot');
    expect(content).toContain('600');
    expect(content).toContain('SIGTERM');
  });

  it('provides offline fallback.html with logo and "Menunggu konten" and zero external network dependencies', () => {
    const html = readFileSync(FALLBACK_HTML, 'utf8');
    expect(html).toContain('Menunggu konten');
    expect(html).toContain('<svg');
    // Must have zero external http:// or https:// resource references (allow only xmlns="http://www.w3.org/2000/svg")
    const stripped = html.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
    expect(stripped).not.toMatch(/https?:\/\//i);
  });

  it('provides node.env.example matching Lampiran C with loopback player URL and default SECURE_CONNECTION=0', () => {
    const env = readFileSync(ENV_EXAMPLE, 'utf8');
    expect(env).toContain('SECURE_CONNECTION=0');
    expect(env).toMatch(/SERVER_URL=https?:\/\//);
    expect(env).toContain('CA_FINGERPRINT=');
    expect(env).toContain('SIGNAGE_STATE_DIR=/var/lib/signage');
    expect(env).toContain('SIGNAGE_PLAYER_URL=http://127.0.0.1:5174/');
    expect(env).toContain('SIGNAGE_PROFILE_DIR=/var/lib/signage/chromium-profile');
  });

  it('provides idempotent install-autostart.sh supporting --dry-run, --data-partition, --overlay (last), and HTTPS validation', () => {
    execFileSync('bash', ['-n', INSTALL_SCRIPT]);
    if (commandExists('shellcheck')) {
      execFileSync('shellcheck', [INSTALL_SCRIPT]);
    }

    const dryRunRes = spawnSync(
      'bash',
      [
        INSTALL_SCRIPT,
        '--dry-run',
        '--server-url',
        'https://192.168.1.10',
        '--ca-fingerprint',
        'a'.repeat(64),
        '--data-partition',
        '/dev/mmcblk0p3',
        '--overlay'
      ],
      { encoding: 'utf8' }
    );
    expect(dryRunRes.status, dryRunRes.stderr).toBe(0);
    const out = dryRunRes.stdout;
    expect(out).toContain('DRY-RUN');
    expect(out).toContain('signage');
    expect(out).toContain('/opt/signage');
    expect(out).toContain('/var/lib/signage');
    expect(out).toContain('/etc/signage/node.env');
    expect(out).toContain('chrony');
    expect(out).toContain('fake-hwclock');
    expect(out).toContain('signage-node.service');
    expect(out).toContain('Power On after AC');

    // --overlay step MUST appear strictly AFTER --data-partition and service enable steps
    const dataPartIdx = out.indexOf('SIGNAGE_DATA');
    const enableIdx = out.indexOf('systemctl enable signage-node.service');
    const overlayIdx = out.indexOf('overlay');
    expect(dataPartIdx).toBeGreaterThan(-1);
    expect(enableIdx).toBeGreaterThan(dataPartIdx);
    expect(overlayIdx).toBeGreaterThan(enableIdx);

    // Default SECURE_CONNECTION=0 accepts LAN http:// URL
    const lanHttpRes = spawnSync(
      'bash',
      [INSTALL_SCRIPT, '--dry-run', '--server-url', 'http://192.168.1.10:3000'],
      { encoding: 'utf8' }
    );
    expect(lanHttpRes.status, lanHttpRes.stderr).toBe(0);
    expect(lanHttpRes.stdout).toContain('SECURE_CONNECTION=0');

    // Reject insecure http:// server URL when --secure-connection 1 is enabled
    const badUrlRes = spawnSync(
      'bash',
      [INSTALL_SCRIPT, '--dry-run', '--secure-connection', '1', '--server-url', 'http://192.168.1.10'],
      { encoding: 'utf8' }
    );
    expect(badUrlRes.status).not.toBe(0);
  });
});
