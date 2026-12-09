import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const LINUX_DEPLOY = resolve(import.meta.dirname, '../deploy/linux');
const INSTALL_SCRIPT = resolve(LINUX_DEPLOY, 'install-autostart.sh');
const NFTABLES_CONF = resolve(LINUX_DEPLOY, 'nftables-signage.conf');
const USBGUARD_CONF = resolve(LINUX_DEPLOY, 'usbguard-rules.conf');
const POLKIT_RULES = resolve(LINUX_DEPLOY, 'polkit-signage.rules');

describe('SN1-6 — Skrip Hardening OS (ND-01/02/03/07/09, SEC-T32 / SEC-T39 / SEC-T41)', () => {
  it('SEC-T41: ships per-UID nftables policy dropping inbound & blocking signage-ui non-loopback egress', () => {
    expect(existsSync(NFTABLES_CONF)).toBe(true);
    const nft = readFileSync(NFTABLES_CONF, 'utf8');
    expect(nft).toContain('policy drop');
    expect(nft).toContain('skuid "signage"');
    expect(nft).toContain('dport 443');
    expect(nft).toContain('dport 123');
    expect(nft).toContain('skuid "signage-ui"');
    expect(nft).toMatch(/oifname\s*!=\s*"lo"\s+drop/);
  });

  it('SEC-T39: ships usbguard policy allowing HID keyboard and rejecting USB mass storage & USB Ethernet', () => {
    expect(existsSync(USBGUARD_CONF)).toBe(true);
    const usb = readFileSync(USBGUARD_CONF, 'utf8');
    expect(usb).toContain('03:01:01');
    expect(usb).toMatch(/reject.*08:\*:\*/);
    expect(usb).toMatch(/reject.*02:\*:\*/);
  });

  it('ND-01: ships minimal polkit rules restricting signage-ui to signage-node restart & reboot only', () => {
    expect(existsSync(POLKIT_RULES)).toBe(true);
    const polkit = readFileSync(POLKIT_RULES, 'utf8');
    expect(polkit).toContain('signage-ui');
    expect(polkit).toContain('signage-node.service');
    expect(polkit).toContain('org.freedesktop.login1.reboot');
  });

  it('supports install-autostart.sh --harden --dry-run (users, polkit, nftables, usbguard, ctrl-alt-del mask, VT lock, overlay last)', () => {
    execFileSync('bash', ['-n', INSTALL_SCRIPT]);
    const out = execFileSync(
      'bash',
      [
        INSTALL_SCRIPT,
        '--harden',
        '--server-url',
        'https://10.10.0.5',
        '--overlay',
        '--dry-run'
      ],
      { encoding: 'utf8' }
    );
    expect(out).toContain('signage-ui');
    expect(out).toContain('/usr/sbin/nologin');
    expect(out).toContain('chromium-policy.json');
    expect(out).toContain('nftables-signage.conf');
    expect(out).toContain('usbguard-rules.conf');
    expect(out).toContain('polkit-signage.rules');
    expect(out).toContain('ctrl-alt-del.target');
    expect(out).toContain('DontVTSwitch');
    expect(out).toContain('unattended-upgrades');

    // --overlay tetap langkah terakhir sesudah seluruh hardening
    const hardenPos = out.indexOf('ctrl-alt-del.target');
    const overlayPos = out.indexOf('enable_overlayfs');
    expect(hardenPos).toBeGreaterThan(-1);
    expect(overlayPos).toBeGreaterThan(hardenPos);
  });
});
