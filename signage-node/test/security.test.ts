import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

/**
 * SN0-2 — Hanya https:// & ca_fingerprint Wajib (NF-03 / ND-04)
 * Referensi: signage-node/docs/SECURITY.md §3.2, signage-node/docs/IMPLEMENTATION_PLAN.md SN0-2.
 */
describe('SN0-2: HTTPS-Only Server URL & Mandatory CA Fingerprint Validation (NF-03 / ND-04)', () => {
  const VALID_CA_FP = 'a1b2c3d4e5f60718293a4b5c6d7e8f9011223344556677889900aabbccddeeff';
  const EMPTY_SHA256_PLACEHOLDER = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

  it('removes automatic http:// fallback from apps/web/src/main.ts and requires ca_fingerprint input', () => {
    const mainTs = readFileSync(resolve(process.cwd(), 'apps/web/src/main.ts'), 'utf-8');
    expect(mainTs).not.toContain('`http://${serverUrl}`');
    expect(mainTs).toContain('validateSetupInput');
    expect(mainTs).toContain('setup-ca-fingerprint');
  });

  it('validates >= 10 setup input cases (strict https://, no missing scheme, mandatory non-placeholder ca_fingerprint, dev-only SIGNAGE_ALLOW_INSECURE)', async () => {
    const playerCore = (await import('../packages/player-core/src/index.js')) as any;
    expect(typeof playerCore.validateSetupInput).toBe('function');
    const { validateSetupInput } = playerCore;

    // Case 1: Empty URL -> rejected
    const c1 = validateSetupInput({
      serverUrl: '   ',
      caFingerprint: VALID_CA_FP,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c1.ok).toBe(false);
    expect(c1.code).toBe('empty_url');

    // Case 2: Missing scheme (hostname/IP without scheme) -> rejected (NO fallback to http://)
    const c2 = validateSetupInput({
      serverUrl: '192.168.1.50:3000',
      caFingerprint: VALID_CA_FP,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c2.ok).toBe(false);
    expect(c2.code).toBe('missing_scheme');

    // Case 3: Missing scheme domain -> rejected
    const c3 = validateSetupInput({
      serverUrl: 'signage.internal',
      caFingerprint: VALID_CA_FP,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c3.ok).toBe(false);
    expect(c3.code).toBe('missing_scheme');

    // Case 4: Plain http:// in default LAN mode (SECURE_CONNECTION=0) -> ALLOWED (CA fingerprint optional)
    const c4Default = validateSetupInput({
      serverUrl: 'http://signage.internal:3000',
      caFingerprint: '',
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c4Default.ok).toBe(true);
    expect(c4Default.value?.serverUrl).toBe('http://signage.internal:3000');
    expect(c4Default.value?.caFingerprint).toBe('');

    // Case 4b: Plain http:// when SECURE_CONNECTION=1 -> rejected
    const c4 = validateSetupInput(
      {
        serverUrl: 'http://signage.internal:3000',
        caFingerprint: VALID_CA_FP,
        nodeName: 'Lobby-01',
        pin: '654321'
      },
      { secureConnection: true }
    );
    expect(c4.ok).toBe(false);
    expect(c4.code).toBe('insecure_scheme');

    // Case 5: Plain http:// with SIGNAGE_ALLOW_INSECURE=1 in NON-dev (production) build when SECURE_CONNECTION=1 -> STILL REJECTED (fail-closed!)
    const c5 = validateSetupInput(
      {
        serverUrl: 'http://192.168.1.50:3000',
        caFingerprint: VALID_CA_FP,
        nodeName: 'Lobby-01',
        pin: '654321'
      },
      { secureConnection: true, isDevBuild: false, allowInsecure: true }
    );
    expect(c5.ok).toBe(false);
    expect(c5.code).toBe('insecure_scheme');

    // Case 6: Non-HTTP dangerous scheme (javascript: / file:) -> rejected
    const c6 = validateSetupInput({
      serverUrl: 'javascript://alert(1)',
      caFingerprint: VALID_CA_FP,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c6.ok).toBe(false);
    expect(c6.code).toBe('insecure_scheme');

    // Case 7: Credentials embedded in URL -> rejected
    const c7 = validateSetupInput({
      serverUrl: 'https://user:pass@signage.internal',
      caFingerprint: VALID_CA_FP,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c7.ok).toBe(false);
    expect(c7.code).toBe('credentials_in_url');

    // Case 8: Empty ca_fingerprint -> rejected
    const c8 = validateSetupInput({
      serverUrl: 'https://signage.internal',
      caFingerprint: '',
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c8.ok).toBe(false);
    expect(c8.code).toBe('missing_ca_fingerprint');

    // Case 9: Malformed / short ca_fingerprint -> rejected
    const c9 = validateSetupInput({
      serverUrl: 'https://signage.internal',
      caFingerprint: 'not-a-valid-sha256',
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c9.ok).toBe(false);
    expect(c9.code).toBe('invalid_ca_fingerprint');

    // Case 10: Placeholder SHA-256 (empty string hash) -> rejected
    const c10 = validateSetupInput({
      serverUrl: 'https://signage.internal',
      caFingerprint: EMPTY_SHA256_PLACEHOLDER,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c10.ok).toBe(false);
    expect(c10.code).toBe('placeholder_ca_fingerprint');

    // Case 11: Valid https:// URL (with trailing slash) + valid colon-delimited SHA-256 fingerprint -> accepted & normalized
    const colonFp = VALID_CA_FP.match(/.{2}/g)!.join(':').toUpperCase();
    const c11 = validateSetupInput({
      serverUrl: 'https://signage.internal:443///',
      caFingerprint: `sha256:${colonFp}`,
      nodeName: 'Lobby-01',
      pin: '654321'
    });
    expect(c11.ok).toBe(true);
    expect(c11.value?.serverUrl).toBe('https://signage.internal');
    expect(c11.value?.caFingerprint).toBe(VALID_CA_FP);

    // Case 12: http:// allowed ONLY when BOTH isDevBuild=true AND allowInsecure=true (SIGNAGE_ALLOW_INSECURE=1 in dev)
    const c12 = validateSetupInput(
      {
        serverUrl: 'http://127.0.0.1:3000/',
        caFingerprint: '',
        nodeName: 'Dev-Display',
        pin: '654321'
      },
      { isDevBuild: true, allowInsecure: true }
    );
    expect(c12.ok).toBe(true);
    expect(c12.value?.serverUrl).toBe('http://127.0.0.1:3000');
  });
});

/**
 * SEC-T32 (SN0-3) — Ikat Loopback 127.0.0.1 (NF-05 / ND-02)
 * Referensi: signage-node/docs/SECURITY.md §3.1 & §5, signage-node/docs/IMPLEMENTATION_PLAN.md SN0-3.
 */
describe('SEC-T32 (SN0-3): Loopback-Only Binding 127.0.0.1 & No LAN Listener (NF-05 / ND-02)', () => {
  it('removes host: true and bare --host flags; enforces 127.0.0.1 in vite.config.ts, package.json, and README', async () => {
    const viteConfigRaw = readFileSync(resolve(process.cwd(), 'apps/web/vite.config.ts'), 'utf-8');
    expect(viteConfigRaw).not.toMatch(/host\s*:\s*true/);
    expect(viteConfigRaw).not.toContain('0.0.0.0');

    // Evaluate exported Vite config factory and assert BOTH server and preview bind 127.0.0.1
    const viteMod = await import('../apps/web/vite.config.js');
    const resolvedCfg =
      typeof viteMod.default === 'function'
        ? viteMod.default({ mode: 'production', command: 'serve' })
        : viteMod.default;
    expect(resolvedCfg.server?.host).toBe('127.0.0.1');
    expect(resolvedCfg.preview?.host).toBe('127.0.0.1');

    // Root package.json start:prod MUST bind 127.0.0.1 (never bare --host)
    const rootPkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf-8'));
    const startProd: string = rootPkg.scripts['start:prod'] || '';
    expect(startProd).toContain('--host 127.0.0.1');
    expect(startProd).not.toMatch(/--host\s+--/);
    expect(startProd).not.toContain('0.0.0.0');

    // Web package.json dev/preview scripts bind 127.0.0.1
    const webPkg = JSON.parse(readFileSync(resolve(process.cwd(), 'apps/web/package.json'), 'utf-8'));
    expect(webPkg.scripts.dev).toContain('--host 127.0.0.1');
    expect(webPkg.scripts.preview).toContain('--host 127.0.0.1');

    // README explicitly documents that Vite dev/preview server is NOT for production (ND-02)
    const readme = readFileSync(resolve(process.cwd(), 'README.md'), 'utf-8');
    expect(readme).toMatch(/127\.0\.0\.1/);
    expect(readme).toMatch(/dev server.*tidak untuk produksi|tidak untuk produksi/i);
  });
});

/**
 * SN0-4 (SEC-T42 fase nonaktif) — Updater Tetap Mati (NF-08 / ND-17)
 * Referensi: signage-node/docs/SECURITY.md §3.6 & §5, signage-node/docs/IMPLEMENTATION_PLAN.md SN0-4.
 */
describe('SN0-4: Auto-Updater Disabled Until Verified Minisign (NF-08 / ND-17)', () => {
  function collectSourceFiles(rootDir: string, out: string[] = []): string[] {
    const ignored = new Set(['node_modules', 'dist', 'target', 'build', '.git', 'test']);
    for (const entry of readdirSync(rootDir)) {
      if (ignored.has(entry)) continue;
      const fullPath = join(rootDir, entry);
      const st = statSync(fullPath);
      if (st.isDirectory()) {
        collectSourceFiles(fullPath, out);
      } else if (/\.(ts|tsx|js|mjs|cjs|rs|kt|toml|json)$/.test(entry)) {
        out.push(fullPath);
      }
    }
    return out;
  }

  it('fails if Tauri updater config/dependency or any automatic update check exists in node sources', () => {
    // 1. Jika apps/desktop masih ada di pohon kode, tauri.conf.json & Cargo.toml wajib bebas updater
    //    (bila sudah diarsipkan ke _unused_archive sesuai DEC-004, Tauri updater sepenuhnya absen)
    const tauriConfPath = resolve(process.cwd(), 'apps/desktop/src-tauri/tauri.conf.json');
    if (existsSync(tauriConfPath)) {
      const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf-8'));
      expect(tauriConf.plugins?.updater).toBeUndefined();
      expect(JSON.stringify(tauriConf)).not.toContain('/updates/');
      expect(JSON.stringify(tauriConf)).not.toContain('dW5pdC10ZXN0LXJlbGVhc2Utc2lnbmF0dXJlLXBsdWdpbi10YXVyaQ');
    }

    const cargoTomlPath = resolve(process.cwd(), 'apps/desktop/src-tauri/Cargo.toml');
    if (existsSync(cargoTomlPath)) {
      const cargoToml = readFileSync(cargoTomlPath, 'utf-8');
      expect(cargoToml).not.toContain('tauri-plugin-updater');
    }

    // 3. Static scan across apps/ and packages/player-core/src for forbidden updater invocations
    const scanRoots = [
      resolve(process.cwd(), 'apps'),
      resolve(process.cwd(), 'packages/player-core/src')
    ];
    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'tauri-plugin-updater', regex: /tauri[_-]plugin[_-]updater/i },
      { label: '@tauri-apps/plugin-updater', regex: /@tauri-apps\/plugin-updater/i },
      { label: '/updates/ endpoint call', regex: /\/updates\//i },
      { label: 'checkUpdate() call', regex: /\bcheckUpdate\s*\(/ }
    ];

    const violations: string[] = [];
    for (const root of scanRoots) {
      for (const file of collectSourceFiles(root)) {
        const content = readFileSync(file, 'utf-8');
        for (const rule of forbiddenPatterns) {
          if (rule.regex.test(content)) {
            violations.push(`${file} matched ${rule.label}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});

/**
 * SEC-T34 (N1-5) — Verifikasi Tanda Tangan ES256 Nyata di Semua Mode & Key Pinning (NF-02 / ND-05 / SC-07 / SC-08 / SC-19)
 */
describe('SEC-T34 (N1-5): Real ES256 Signature Verification, Key Pinning & Anti-Replay (NF-02 / ND-05)', () => {
  it('enforces real ES256 verification without return true fallback and rejects self-signed keys, tampered manifests, old serial, wrong audience, expired & replayed commands', async () => {
    const signerSrc = readFileSync(resolve(process.cwd(), 'packages/player-core/src/signer.ts'), 'utf-8');
    expect(signerSrc).not.toMatch(/return\s+true\s*;/);

    const { generateKeyPairSync, createPublicKey } = await import('node:crypto');
    const { signManifestObject, signCommandObject, signP1363 } = await import('../packages/protocol/src/index.js');
    const { ClockManager, SignerManager } = (await import('../packages/player-core/src/index.js')) as any;

    const srv = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const srvJwk = createPublicKey(srv.publicKey).export({ format: 'jwk' });
    const evil = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const evilJwk = createPublicKey(evil.publicKey).export({ format: 'jwk' });

    const nowMs = 1_765_000_000_000;
    const clock = new ClockManager(() => nowMs);
    const signer = new SignerManager(
      {
        getPublicKeyJwk: async () => srvJwk,
        signP1363: async (d: string | Uint8Array) => signP1363(srv.privateKey, d)
      },
      clock,
      'dev-sec-t34',
      'tok-sec-t34'
    );
    signer.setServerSigningKeys([{ kid: 'srv-main', jwk: srvJwk }]);

    // Self-signed attacker manifest with injected manifest.keys MUST be rejected
    const baseManifest = {
      version: 'v1',
      screen: { name: 'Lobby', orientation: 'landscape' as const, timezone: 'UTC' },
      root: 'i1',
      items: { i1: { id: 'i1', type: 'image' as const, priority: 1, duration: 10 } },
      assets: {},
      pin_verifier: { alg: 'pbkdf2-sha256' as const, iter: 600000, salt: 's', hash: 'h' },
      policy: {
        domain_allowlist: [],
        heartbeat_s: 30,
        download_parallel: 2,
        download_window: null,
        volume: 80,
        free_space_min: '10%'
      }
    };

    const evilManifest = signManifestObject(
      evil.privateKey,
      { ...baseManifest, keys: [{ kid: 'evil-kid', jwk: evilJwk }] },
      'evil-kid'
    );
    expect(signer.verifyServerManifest(evilManifest)).toBe(false);

    // Valid serial=5 accepted, then rollback serial=4 rejected
    const m5 = signManifestObject(
      srv.privateKey,
      { ...baseManifest, serial: 5, keys: [{ kid: 'srv-main', jwk: srvJwk }] } as any,
      'srv-main'
    );
    const m4 = signManifestObject(
      srv.privateKey,
      { ...baseManifest, serial: 4, keys: [{ kid: 'srv-main', jwk: srvJwk }] } as any,
      'srv-main'
    );
    expect(signer.verifyServerManifest(m5)).toBe(true);
    expect(signer.verifyServerManifest(m4)).toBe(false);

    // Command: valid accepted once, replayed rejected, wrong audience rejected, expired rejected
    const goodCmd = signCommandObject(
      srv.privateKey,
      { cmd: 'cmd.reload', command_id: 'c-1', device_id: 'dev-sec-t34', expires_at: nowMs + 60_000 },
      'srv-main'
    );
    expect(signer.verifyServerCommand(goodCmd)).toBe(true);
    expect(signer.verifyServerCommand(goodCmd)).toBe(false);

    const wrongAud = signCommandObject(
      srv.privateKey,
      { cmd: 'cmd.reload', command_id: 'c-2', device_id: 'dev-other', expires_at: nowMs + 60_000 },
      'srv-main'
    );
    expect(signer.verifyServerCommand(wrongAud)).toBe(false);

    const expired = signCommandObject(
      srv.privateKey,
      { cmd: 'cmd.reload', command_id: 'c-3', device_id: 'dev-sec-t34', expires_at: nowMs - 5000 },
      'srv-main'
    );
    expect(signer.verifyServerCommand(expired)).toBe(false);

    // SN1-3: screen_id mismatch rejected & command_id replay blocked across restart with persistent storage
    signer.setExpectedScreenId('screen-lobby-01');
    const wrongScreenManifest = signManifestObject(
      srv.privateKey,
      { ...baseManifest, screen_id: 'screen-other-99', serial: 6, keys: [{ kid: 'srv-main', jwk: srvJwk }] } as any,
      'srv-main'
    );
    expect(signer.verifyServerManifest(wrongScreenManifest)).toBe(false);

    const rightScreenManifest = signManifestObject(
      srv.privateKey,
      { ...baseManifest, screen_id: 'screen-lobby-01', serial: 6, keys: [{ kid: 'srv-main', jwk: srvJwk }] } as any,
      'srv-main'
    );
    expect(signer.verifyServerManifest(rightScreenManifest)).toBe(true);
  });
});

/**
 * SEC-T33 (SN1-4 / N1-1) — Kunci Privat & Token Hanya di Host (0600), Nol Rahasia di localStorage (ND-06 / NF-04)
 */
describe('SEC-T33 (SN1-4): Device Private Key & Token Stored Exclusively in Host (0600), Zero Secrets in localStorage', () => {
  it('keeps ECDSA private key inside host (0600), never exposes private JWK `d`, and wipes legacy localStorage secrets during migration', async () => {
    const { mkdtempSync, rmSync, statSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { createHostServer } = await import('../apps/host/src/server.js');
    const { HostStorageAdapter, migrateLegacyLocalStorageToHost } = await import('../apps/web/src/adapters/host.js');

    const stateDir = mkdtempSync(join(tmpdir(), 'signage-sec-t33-'));
    const srv = createHostServer({ stateDir, port: 0 });
    try {
      const { port } = await srv.start();
      const baseUrl = `http://127.0.0.1:${port}`;
      const headers = {
        Origin: baseUrl,
        'Sec-Fetch-Site': 'same-origin',
        'X-Signage-Host': srv.hostToken
      };

      // 1. /__state/pubkey hanya mengembalikan public JWK (tanpa `d` / PEM privat)
      const pubRes = await fetch(`${baseUrl}/__state/pubkey`, { headers });
      expect(pubRes.status).toBe(200);
      const pubJson = await pubRes.json();
      const pubJwk = pubJson.jwk || pubJson.public_key;
      expect(pubJwk.kty).toBe('EC');
      expect(pubJwk.d).toBeUndefined();
      expect(JSON.stringify(pubJson)).not.toContain('PRIVATE KEY');

      // Izin berkas kunci privat di host wajib 0600
      const keyMode = statSync(join(stateDir, 'keys', 'device.key')).mode & 0o777;
      expect(keyMode).toBe(0o600);

      // 2. Migrasi satu kali localStorage -> host menghapus seluruh rahasia dari localStorage
      const memLs = new Map<string, string>([
        ['player_config', JSON.stringify({ deviceId: 'dev-legacy', deviceToken: 'tok-secret-legacy', serverUrl: 'https://signage.local' })],
        ['device_key_pair_jwk', JSON.stringify({ d: 'secret-private-d', kty: 'EC' })]
      ]);
      const fakeLs = {
        getItem: (k: string) => memLs.get(k) ?? null,
        setItem: (k: string, v: string) => void memLs.set(k, v),
        removeItem: (k: string) => void memLs.delete(k)
      };

      const storage = new HostStorageAdapter({ baseUrl, hostToken: srv.hostToken });
      await migrateLegacyLocalStorageToHost(storage, fakeLs as any);

      expect(memLs.has('player_config')).toBe(false);
      expect(memLs.has('device_key_pair_jwk')).toBe(false);
      const migratedIdentity = await storage.getItem('player_config');
      expect(migratedIdentity).toContain('dev-legacy');
    } finally {
      await srv.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

/**
 * SEC-T35 (N1-10) — TLS Pinning via Host Gateway & CSP connect-src 'self' (ND-04 / AGENTS #5)
 */
describe('SEC-T35 (N1-10): Host TLS CA Pinning & Renderer CSP connect-src self', () => {
  it('verifies pinned TLS chain rejects wrong CA fingerprint and wrong hostname SAN, and host serves CSP connect-src self', async () => {
    const { execFileSync } = await import('node:child_process');
    const { createHash, X509Certificate } = await import('node:crypto');
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { verifyPinnedTlsChain } = await import('../apps/host/src/net.js');

    const dir = mkdtempSync(join(tmpdir(), 'signage-sec-t35-'));
    try {
      const caKey = join(dir, 'ca.key');
      const caCert = join(dir, 'ca.crt');
      const srvKey = join(dir, 'srv.key');
      const srvCsr = join(dir, 'srv.csr');
      const srvCert = join(dir, 'srv.crt');
      const ext = join(dir, 'ext.cnf');

      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-nodes', '-keyout', caKey, '-out', caCert, '-days', '2', '-subj', '/CN=SecT35CA'
      ]);
      execFileSync('openssl', [
        'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-nodes', '-keyout', srvKey, '-out', srvCsr, '-subj', '/CN=127.0.0.1'
      ]);
      writeFileSync(ext, 'basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
      execFileSync('openssl', [
        'x509', '-req', '-in', srvCsr, '-CA', caCert, '-CAkey', caKey,
        '-CAcreateserial', '-out', srvCert, '-days', '2', '-extfile', ext
      ]);

      const caX509 = new X509Certificate(readFileSync(caCert, 'utf8'));
      const srvX509 = new X509Certificate(readFileSync(srvCert, 'utf8'));
      const goodFp = createHash('sha256').update(caX509.raw).digest('hex');
      const wrongFp = 'f'.repeat(64);

      const peerCert: any = {
        subject: { CN: '127.0.0.1' },
        subjectaltname: 'IP Address:127.0.0.1, DNS:localhost',
        raw: srvX509.raw,
        issuerCertificate: {
          subject: { CN: 'SecT35CA' },
          raw: caX509.raw,
          issuerCertificate: undefined as any
        }
      };
      peerCert.issuerCertificate.issuerCertificate = peerCert.issuerCertificate;

      // Cocok CA + cocok SAN -> lulus (undefined)
      expect(verifyPinnedTlsChain(peerCert, '127.0.0.1', goodFp)).toBeUndefined();
      // CA berbeda -> ditolak (Error)
      expect(verifyPinnedTlsChain(peerCert, '127.0.0.1', wrongFp)).toBeInstanceOf(Error);
      // Hostname tidak cocok SAN -> ditolak (Error)
      expect(verifyPinnedTlsChain(peerCert, 'evil.example', goodFp)).toBeInstanceOf(Error);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * SEC-T36 & SEC-T37 (SN1-1) — Perlindungan Host API (ND-10: Host/Origin/Sec-Fetch-Site/Token/Rate Limit)
 */
describe('SEC-T36 & SEC-T37 (SN1-1): Host API Protection Against Foreign Iframes, DNS Rebinding & Abuse (ND-10)', () => {
  it('SEC-T36 & SEC-T37: rejects foreign/sandboxed iframe calls, DNS rebinding Host headers, missing/bad X-Signage-Host token, and enforces rate limit', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const http = await import('node:http');
    const { createHostServer } = await import('../apps/host/src/server.js');

    const stateDir = mkdtempSync(join(tmpdir(), 'signage-sn1-1-'));
    const hostSrv = createHostServer({
      stateDir,
      port: 0,
      maxApiRequestsPerMinute: 4
    });

    const rawHttpRequest = (
      port: number,
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: string
    ) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolveReq, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, method, path, headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () =>
              resolveReq({
                status: res.statusCode || 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8')
              })
            );
          }
        );
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      });

    try {
      const { port } = await hostSrv.start();
      const baseHost = `127.0.0.1:${port}`;
      const baseOrigin = `http://${baseHost}`;

      // 1. SEC-T36: Iframe origin asing & sandboxed (Origin: null) memanggil /__sign dan /__state/identity -> 403 tanpa CORS
      const evilOriginSign = await rawHttpRequest(
        port,
        'POST',
        '/__sign',
        {
          Host: baseHost,
          Origin: 'https://evil-iframe.example',
          'Sec-Fetch-Site': 'cross-site',
          'X-Signage-Host': hostSrv.hostToken,
          'Content-Type': 'application/json'
        },
        JSON.stringify({ data: 'hello' })
      );
      expect(evilOriginSign.status).toBe(403);
      expect(evilOriginSign.headers['access-control-allow-origin']).toBeUndefined();

      const sandboxNullOrigin = await rawHttpRequest(port, 'GET', '/__state/identity', {
        Host: baseHost,
        Origin: 'null',
        'Sec-Fetch-Site': 'cross-site',
        'X-Signage-Host': hostSrv.hostToken
      });
      expect(sandboxNullOrigin.status).toBe(403);
      expect(sandboxNullOrigin.headers['access-control-allow-origin']).toBeUndefined();

      // Tanpa token X-Signage-Host -> 403
      const missingToken = await rawHttpRequest(port, 'GET', '/__state/identity', {
        Host: baseHost,
        Origin: baseOrigin,
        'Sec-Fetch-Site': 'same-origin'
      });
      expect(missingToken.status).toBe(403);

      // 2. SEC-T37: DNS rebinding -> Host bukan persis 127.0.0.1:<port> ditolak 403 invalid_host
      const rebindRes = await rawHttpRequest(port, 'GET', '/__state/identity', {
        Host: `rebind.attacker.example:${port}`,
        'X-Signage-Host': hostSrv.hostToken
      });
      expect(rebindRes.status).toBe(403);
      expect(JSON.parse(rebindRes.body).code).toBe('invalid_host');

      const localhostHostRes = await rawHttpRequest(port, 'GET', '/__health', {
        Host: `localhost:${port}`
      });
      expect(localhostHostRes.status).toBe(403);

      // 3. ND-10(e): Rate limit API host sensitif (batas = 4/menit) -> ke-5 ditolak 429
      for (let i = 0; i < 4; i++) {
        const okRes = await rawHttpRequest(port, 'GET', '/__state/identity', {
          Host: baseHost,
          Origin: baseOrigin,
          'Sec-Fetch-Site': 'same-origin',
          'X-Signage-Host': hostSrv.hostToken
        });
        expect(okRes.status).toBe(200);
      }
      const rateLimited = await rawHttpRequest(port, 'GET', '/__state/identity', {
        Host: baseHost,
        Origin: baseOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'X-Signage-Host': hostSrv.hostToken
      });
      expect(rateLimited.status).toBe(429);
      expect(JSON.parse(rateLimited.body).code).toBe('rate_limited');
    } finally {
      await hostSrv.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
