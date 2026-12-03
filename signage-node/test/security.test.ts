import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildApp } from '../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../signage-server/apps/server/src/config/index.js';

/**
 * Baseline Security Verification Suite — signage-node
 * (SEC-T30..T44 akan ditambahkan bertahap pada tugas SN0-1..SN1-10 sesuai IMPLEMENTATION_PLAN.md)
 */
describe('Signage Node Security Baseline & Protocol Contract Parity', () => {
  it('keeps PROTOCOL_CONTRACT.md and SECURITY_PROTOCOL.md byte-identical with signage-server', () => {
    const nodeContract = readFileSync(resolve(process.cwd(), 'docs/PROTOCOL_CONTRACT.md'), 'utf-8');
    const serverContract = readFileSync(resolve(process.cwd(), '../signage-server/docs/PROTOCOL_CONTRACT.md'), 'utf-8');
    expect(nodeContract).toBe(serverContract);

    const nodeSecProto = readFileSync(resolve(process.cwd(), 'docs/SECURITY_PROTOCOL.md'), 'utf-8');
    const serverSecProto = readFileSync(resolve(process.cwd(), '../signage-server/docs/SECURITY_PROTOCOL.md'), 'utf-8');
    expect(nodeSecProto).toBe(serverSecProto);
  });

  it('verifies server pairing endpoint enforces SK0-1 default-deny (401 without Admin session)', async () => {
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: '/tmp/signage-node-sec-baseline',
      COOKIE_SECRET: 'node-sec-baseline-secret-at-least-32-chars'
    });
    const app = buildApp(config);
    await app.ready();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/screens/screen-lobby-01/pair',
        payload: { code: 'ABCDEF' }
      });
      expect(res.statusCode).toBe(401);
    } finally {
      (app as any).realtimeService.close();
      await app.close();
    }
  });
});

/**
 * SEC-T30 & SEC-T31 — Setup di Belakang PIN + Lockout Persisten dengan clock_anchor (NF-01 / ND-08 / SN0-1)
 * Referensi: signage-node/docs/SECURITY.md §3.2 & §5, signage-node/docs/IMPLEMENTATION_PLAN.md SN0-1.
 */
describe('SEC-T30 & SEC-T31: PIN-Gated Setup & Persistent Lockout Across Power Loss (NF-01 / ND-08)', () => {
  function createMockStorage() {
    const store = new Map<string, string>();
    return {
      store,
      adapter: {
        getItem: async (k: string) => store.get(k) ?? null,
        setItem: async (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: async (k: string) => {
          store.delete(k);
        },
        saveAsset: async (sha: string) => `/assets/${sha}`,
        getAssetUri: async () => null,
        hasAsset: async () => false,
        listAssets: async () => [],
        deleteAsset: async () => {}
      }
    };
  }

  it('SEC-T30: never statically embeds setup form in index.html and blocks PAIRED Ctrl+S/setup until valid PIN', async () => {
    // 1. Static DOM check: #setup-form-card / #setup-server-url MUST NOT be rendered statically in index.html
    // (ND-08: "Sebelum PIN benar: setup tidak tampil sama sekali (tidak sekadar tersembunyi)")
    const indexHtml = readFileSync(resolve(process.cwd(), 'apps/web/index.html'), 'utf-8');
    expect(indexHtml).not.toContain('id="setup-form-card"');
    expect(indexHtml).not.toContain('id="setup-server-url"');
    expect(indexHtml).not.toContain('value="123456"');

    // 2. Runtime SetupGuard check on PAIRED node
    const playerCore = (await import('../packages/player-core/src/index.js')) as any;
    expect(typeof playerCore.SetupGuard).toBe('function');

    const { ClockManager, LockManager, SetupGuard } = playerCore;
    const { adapter: storage } = createMockStorage();
    const clock = new ClockManager();
    clock.updateFromServerTime(1_765_000_000_000);
    await clock.persistAnchor(storage);

    const telemetry = { recordEvent: async () => {} };
    const lock = new LockManager(telemetry, storage, clock);
    const verifier = await LockManager.createVerifier('654321');
    lock.setPinVerifier(verifier);
    lock.setRequirePin(true);

    const guard = new SetupGuard(lock, true); // node is PAIRED
    expect(guard.getMode()).toBe('playback');
    expect(guard.shouldRenderSetupForm()).toBe(false);
    expect(guard.shouldRenderPinPrompt()).toBe(false);

    // Simulate pressing Ctrl+S on PAIRED node -> MUST show ONLY PIN prompt, NEVER setup form
    guard.requestOpenSetup();
    expect(guard.getMode()).toBe('pin_prompt');
    expect(guard.shouldRenderPinPrompt()).toBe(true);
    expect(guard.shouldRenderSetupForm()).toBe(false);
    expect(guard.canApplyServerChange(true)).toBe(false);

    // Wrong PIN keeps form unrendered
    const badRes = await guard.submitPin('000000');
    expect(badRes.unlocked).toBe(false);
    expect(guard.getMode()).toBe('pin_prompt');
    expect(guard.shouldRenderSetupForm()).toBe(false);

    // Correct PIN unlocks setup form
    const okRes = await guard.submitPin('654321');
    expect(okRes.unlocked).toBe(true);
    expect(guard.getMode()).toBe('setup_form');
    expect(guard.shouldRenderSetupForm()).toBe(true);

    // On PAIRED node, changing server still requires explicit double confirmation (ND-08)
    expect(guard.canApplyServerChange(false)).toBe(false);
    expect(guard.canApplyServerChange(true)).toBe(true);

    // Fail-closed: PAIRED node with missing pinVerifier MUST NOT unlock
    const lockNoVerifier = new LockManager(telemetry, storage, clock);
    lockNoVerifier.setRequirePin(true);
    const guardFailClosed = new SetupGuard(lockNoVerifier, true);
    guardFailClosed.requestOpenSetup();
    const failClosedRes = await guardFailClosed.submitPin('654321');
    expect(failClosedRes.unlocked).toBe(false);
    expect(guardFailClosed.shouldRenderSetupForm()).toBe(false);
  });

  it('SEC-T31: persists 5->15->60 min lockout across power loss and clock rollback using clock_anchor', async () => {
    const playerCore = (await import('../packages/player-core/src/index.js')) as any;
    const { ClockManager, LockManager } = playerCore;
    const { adapter: storage } = createMockStorage();

    let fakeWallMs = 1_765_000_000_000;
    const nowProvider = () => fakeWallMs;

    const clock1 = new ClockManager(nowProvider);
    clock1.updateFromServerTime(1_765_000_000_000);
    await clock1.persistAnchor(storage);

    const telemetry = { recordEvent: async () => {} };
    const lock1 = new LockManager(telemetry, storage, clock1);
    const verifier = await LockManager.createVerifier('888999');
    lock1.setPinVerifier(verifier);
    lock1.setRequirePin(true);

    // 5 consecutive wrong PIN attempts -> locked for 5 minutes (300s)
    for (let i = 0; i < 5; i++) {
      expect(await lock1.verifyPin('111111')).toBe(false);
    }
    expect(lock1.isLockedOut()).toBe(true);
    const remaining1 = lock1.getLockoutRemainingSeconds();
    expect(remaining1).toBeGreaterThanOrEqual(295);
    expect(remaining1).toBeLessThanOrEqual(300);

    // Simulate POWER LOSS + RTC RESET to 1970-01-01 (Raspberry Pi without battery RTC)
    fakeWallMs = 10_000; // 10 seconds since epoch!
    const clockAfterReboot = new ClockManager(nowProvider);
    await clockAfterReboot.loadAnchor(storage);
    // Monotonic clock_anchor prevents time from rolling back before persisted anchor!
    expect(clockAfterReboot.getCorrectedTimeMs()).toBeGreaterThanOrEqual(1_765_000_000_000);

    const lockAfterReboot = new LockManager(telemetry, storage, clockAfterReboot);
    lockAfterReboot.setPinVerifier(verifier);
    lockAfterReboot.setRequirePin(true);
    await lockAfterReboot.loadState();

    // MUST STILL BE LOCKED even with correct PIN!
    expect(lockAfterReboot.isLockedOut()).toBe(true);
    expect(await lockAfterReboot.verifyPin('888999')).toBe(false);

    // Advance clock past 5 minutes -> next wrong attempt escalates to 15 minutes (900s)
    fakeWallMs = 1_765_000_000_000 + 6 * 60 * 1000;
    clockAfterReboot.updateFromServerTime(fakeWallMs);
    expect(lockAfterReboot.isLockedOut()).toBe(false);
    expect(await lockAfterReboot.verifyPin('222222')).toBe(false);
    expect(lockAfterReboot.isLockedOut()).toBe(true);
    expect(lockAfterReboot.getLockoutRemainingSeconds()).toBeGreaterThanOrEqual(895);
    expect(lockAfterReboot.getLockoutRemainingSeconds()).toBeLessThanOrEqual(900);

    // Advance clock past 15 minutes -> next wrong attempt escalates to 60 minutes (3600s)
    fakeWallMs += 16 * 60 * 1000;
    clockAfterReboot.updateFromServerTime(fakeWallMs);
    expect(await lockAfterReboot.verifyPin('333333')).toBe(false);
    expect(lockAfterReboot.isLockedOut()).toBe(true);
    expect(lockAfterReboot.getLockoutRemainingSeconds()).toBeGreaterThanOrEqual(3595);
    expect(lockAfterReboot.getLockoutRemainingSeconds()).toBeLessThanOrEqual(3600);
  });
});
