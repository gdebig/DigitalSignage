import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  shouldBlockKioskShortcut,
  installKioskEscapeGuard
} from '../apps/web/src/kiosk-guard.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const POLICY_PATH = resolve(ROOT_DIR, 'deploy/linux/chromium-policy.json');
const KIOSK_SCRIPT = resolve(ROOT_DIR, 'deploy/linux/signage-kiosk.sh');

describe('SEC-T38 (SN1-5) — Kebijakan Chromium Terkelola & Pengujian Kiosk Escape (ND-13 / ND-14)', () => {
  it('ships complete ND-13 managed Chromium policy blocking chrome://, view-source:, file://, DevTools, extensions & egress', () => {
    expect(existsSync(POLICY_PATH)).toBe(true);
    const policy = JSON.parse(readFileSync(POLICY_PATH, 'utf8'));

    expect(policy.URLBlocklist).toContain('*');
    expect(policy.URLBlocklist).toContain('chrome://*');
    expect(policy.URLBlocklist).toContain('view-source:*');
    expect(policy.URLBlocklist).toContain('file://*');
    expect(policy.URLBlocklist).toContain('javascript:*');
    expect(policy.URLAllowlist).toEqual(['http://127.0.0.1:5174/*']);
    expect(policy.DeveloperToolsAvailability).toBe(2);
    expect(policy.ExtensionInstallBlocklist).toEqual(['*']);
    expect(policy.PasswordManagerEnabled).toBe(false);
    expect(policy.AutofillAddressEnabled).toBe(false);
    expect(policy.AutofillCreditCardEnabled).toBe(false);
    expect(policy.PrintingEnabled).toBe(false);
    expect(policy.AllowFileSelectionDialogs).toBe(false);
    expect(policy.DefaultGeolocationSetting).toBe(2);
    expect(policy.DefaultNotificationsSetting).toBe(2);
    expect(policy.DefaultWebUsbGuardSetting).toBe(2);
    expect(policy.DefaultSerialGuardSetting).toBe(2);
    expect(policy.DefaultSensorsSetting).toBe(2);
    expect(policy.BrowserSignin).toBe(0);
    expect(policy.SyncDisabled).toBe(true);
    expect(policy.MetricsReportingEnabled).toBe(false);
    expect(policy.TranslateEnabled).toBe(false);
    expect(policy.IncognitoModeAvailability).toBe(1);
    expect(policy.SafeBrowsingEnabled).toBe(false);
  });

  it('enforces ND-13 flags in signage-kiosk.sh without --no-sandbox or --remote-debugging-port', () => {
    execFileSync('bash', ['-n', KIOSK_SCRIPT]);
    const script = readFileSync(KIOSK_SCRIPT, 'utf8');
    expect(script).toContain('--kiosk');
    expect(script).toContain('--disable-pinch');
    expect(script).toContain('--overscroll-history-navigation=0');
    expect(script).toContain('--disable-features=Translate,InfobarForExtensionInstall');
    expect(script).not.toContain('--no-sandbox');
    expect(script).not.toContain('--remote-debugging-port');
  });

  it('blocks all ND-14 kiosk escape shortcuts, right-click contextmenu, and drag-drop while preserving PIN-gated Ctrl+S', () => {
    const blockedCases = [
      { key: 'F11' },
      { key: 'F12' },
      { key: 'l', ctrlKey: true },
      { key: 't', ctrlKey: true },
      { key: 'n', ctrlKey: true },
      { key: 'w', ctrlKey: true },
      { key: 'N', ctrlKey: true, shiftKey: true },
      { key: 'I', ctrlKey: true, shiftKey: true },
      { key: 'J', ctrlKey: true, shiftKey: true },
      { key: 'u', ctrlKey: true },
      { key: 'F4', altKey: true },
      { key: 't', ctrlKey: true, altKey: true }
    ];
    for (const ev of blockedCases) {
      expect(shouldBlockKioskShortcut(ev)).toBe(true);
    }

    // Ctrl+S tetap diteruskan ke gerbang PIN ND-08
    expect(shouldBlockKioskShortcut({ key: 's', ctrlKey: true })).toBe(false);

    // Uji listener DOM (keydown, contextmenu, dragover, drop)
    const listeners = new Map<string, Array<(ev: any) => void>>();
    const fakeDoc: any = {
      addEventListener: (type: string, fn: (ev: any) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener: (type: string, fn: (ev: any) => void) => {
        const list = (listeners.get(type) ?? []).filter((f) => f !== fn);
        listeners.set(type, list);
      }
    };

    const cleanup = installKioskEscapeGuard(fakeDoc);
    let prevented = 0;
    const dispatch = (type: string, extra: Record<string, any> = {}) => {
      for (const fn of listeners.get(type) ?? []) {
        fn({
          ...extra,
          preventDefault: () => {
            prevented += 1;
          },
          stopPropagation: () => {}
        });
      }
    };

    dispatch('keydown', { key: 'F12' });
    dispatch('contextmenu');
    dispatch('dragover');
    dispatch('drop');
    expect(prevented).toBe(4);
    cleanup();
  });
});
