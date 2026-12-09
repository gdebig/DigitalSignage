import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SERVICE_FILE = resolve(import.meta.dirname, '../deploy/linux/signage-node.service');

describe('SEC-T40 (SN1-7) — Sandbox Systemd Penuh (ND-15 / ND-16)', () => {
  it('contains all ND-15 Lampiran A sandbox directives, passes systemd-analyze verify, and achieves exposure score <= 2.5', () => {
    const content = readFileSync(SERVICE_FILE, 'utf8');

    const requiredDirectives = [
      'Type=notify',
      'WatchdogSec=60',
      'UMask=0077',
      'NoNewPrivileges=true',
      'ProtectSystem=strict',
      'ProtectHome=true',
      'PrivateTmp=true',
      'PrivateDevices=true',
      'DeviceAllow=/dev/cec0 rw',
      'ProtectKernelTunables=true',
      'ProtectKernelModules=true',
      'ProtectKernelLogs=true',
      'ProtectControlGroups=true',
      'ProtectClock=true',
      'ProtectHostname=true',
      'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX',
      'RestrictNamespaces=true',
      'RestrictRealtime=true',
      'LockPersonality=true',
      'RestrictSUIDSGID=true',
      'CapabilityBoundingSet=',
      'SystemCallFilter=@system-service',
      'SystemCallArchitectures=native',
      'ReadWritePaths=/var/lib/signage'
    ];
    for (const d of requiredDirectives) {
      expect(content).toContain(d);
    }

    // 1. Verifikasi sintaks systemd nyata
    execFileSync('systemd-analyze', ['verify', SERVICE_FILE], { stdio: 'pipe' });

    // 2. SEC-T40: Skor eksposur nyata `systemd-analyze security --offline=true` wajib <= 2.5
    const secOut = execFileSync(
      'systemd-analyze',
      ['security', '--offline=true', '--no-pager', SERVICE_FILE],
      { encoding: 'utf8' }
    );
    const match = secOut.match(/Overall exposure level[^:]*:\s*([0-9]+(?:\.[0-9]+)?)/i);
    expect(match).toBeTruthy();
    const score = Number.parseFloat(match![1]);
    expect(Number.isFinite(score)).toBe(true);
    expect(score).toBeLessThanOrEqual(2.5);
  });
});
