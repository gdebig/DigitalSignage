import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import {
  canonicalizeJson,
  signCommandObject,
  signManifestObject,
  signP1363,
  type Manifest
} from '@signage/protocol';
import {
  ClockManager,
  SignerManager,
  SyncEngine,
  verifyEs256JwkAsync,
  verifyEs256JwkSync
} from '../src/index.js';

const SIGNER_SRC = resolve(import.meta.dirname, '../src/signer.ts');
const CONNECTION_SRC = resolve(import.meta.dirname, '../src/connection.ts');

function createMemStorage() {
  const kv = new Map<string, string>();
  const assets = new Map<string, Uint8Array>();
  return {
    kv,
    adapter: {
      getItem: async (k: string) => kv.get(k) ?? null,
      setItem: async (k: string, v: string) => {
        kv.set(k, v);
      },
      removeItem: async (k: string) => {
        kv.delete(k);
      },
      saveAsset: async (sha: string, data: Uint8Array) => {
        assets.set(sha, data);
        return `/local/${sha}`;
      },
      getAssetUri: async (sha: string) => (assets.has(sha) ? `/local/${sha}` : null),
      hasAsset: async (sha: string) => assets.has(sha),
      listAssets: async () => Array.from(assets.keys()),
      deleteAsset: async (sha: string) => {
        assets.delete(sha);
      }
    }
  };
}

describe('N1-5 — Verifikasi Tanda Tangan ES256 Nyata (NF-02 / ND-05 / SC-07 / SC-08 / SC-19 / SEC-T34 / T-25)', () => {
  const genEcKey = () => {
    const pair = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const jwk = createPublicKey(pair.publicKey).export({ format: 'jwk' });
    return { ...pair, jwk };
  };

  const serverKey1 = genEcKey();
  const serverKey2 = genEcKey();
  const attackerKey = genEcKey();
  const deviceKey = genEcKey();

  const mockKeyStore = {
    getPublicKeyJwk: async () => deviceKey.jwk,
    signP1363: async (d: string | Uint8Array) => signP1363(deviceKey.privateKey, d)
  };

  function makeManifest(
    version: string,
    signingPrivPem: string,
    kid: string,
    keys: Array<{ kid: string; jwk: JsonWebKey }>,
    extra: Record<string, any> = {}
  ): Manifest {
    return signManifestObject(
      signingPrivPem,
      {
        version,
        screen: { name: 'Lobby', orientation: 'landscape', timezone: 'Asia/Jakarta' },
        root: 'i1',
        items: { i1: { id: 'i1', type: 'image', priority: 1, duration: 10 } },
        assets: {},
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        policy: {
          domain_allowlist: [],
          heartbeat_s: 30,
          download_parallel: 2,
          download_window: null,
          volume: 80,
          free_space_min: '10%'
        },
        keys,
        ...extra
      } as any,
      kid
    );
  }

  it('NF-02 static gate: signer.ts bebas dari fallback return true dan connection.ts tidak menerima p.key tak tepercaya', () => {
    const signerCode = readFileSync(SIGNER_SRC, 'utf8');
    expect(signerCode).not.toMatch(/return\s+true\s*;/);

    const connCode = readFileSync(CONNECTION_SRC, 'utf8');
    expect(connCode).not.toContain('setServerSigningKeys([p.key])');
  });

  it('verifikasi ES256 nyata (@noble/curves & WebCrypto) lulus pada 20 tanda tangan OpenSSL (high-S & low-S) dan menolak 1-bit flip', async () => {
    for (let i = 0; i < 20; i++) {
      const canonical = canonicalizeJson({ version: `v-${i}`, idx: i, nested: { a: 1, b: 'ok' } });
      const sig = signP1363(serverKey1.privateKey, canonical);
      expect(verifyEs256JwkSync(serverKey1.jwk, canonical, sig)).toBe(true);
      expect(await verifyEs256JwkAsync(serverKey1.jwk, canonical, sig)).toBe(true);

      // Ubah 1 karakter payload -> wajib ditolak
      const tampered = canonical.replace(`v-${i}`, `x-${i}`);
      expect(verifyEs256JwkSync(serverKey1.jwk, tampered, sig)).toBe(false);
      expect(await verifyEs256JwkAsync(serverKey1.jwk, tampered, sig)).toBe(false);

      // Verifikasi dengan kunci berbeda -> wajib ditolak
      expect(verifyEs256JwkSync(attackerKey.jwk, canonical, sig)).toBe(false);
    }
  });

  it('SC-19 key pinning: menolak manifest.keys self-signed palsu; hanya menambah kunci baru bila ditandatangani kunci ter-pin', async () => {
    const { adapter: storage } = createMemStorage();
    const clock = new ClockManager();
    const signer = new SignerManager(mockKeyStore, clock, 'dev-pin-1', 'tok-1', storage);
    await signer.pinServerSigningKeys([{ kid: 'srv-1', jwk: serverKey1.jwk }], storage);

    // 1. Penyerang menyisipkan kunci sendiri di manifest.keys & menandatangani sendiri -> WAJIB DITOLAK
    const evilManifest = makeManifest(
      'v-evil',
      attackerKey.privateKey,
      'evil-kid',
      [{ kid: 'evil-kid', jwk: attackerKey.jwk }]
    );
    expect(signer.verifyServerManifest(evilManifest)).toBe(false);

    // 2. Rotasi sah: server menandatangani manifest yang mengumumkan srv-2 menggunakan srv-1 (sudah ter-pin)
    const rotationManifest = makeManifest(
      'v-rotate',
      serverKey1.privateKey,
      'srv-1',
      [
        { kid: 'srv-1', jwk: serverKey1.jwk },
        { kid: 'srv-2', jwk: serverKey2.jwk }
      ]
    );
    expect(signer.verifyServerManifest(rotationManifest)).toBe(true);

    // 3. Manifest berikutnya ditandatangani oleh srv-2 -> DITERIMA, dan bertahan setelah reload dari storage!
    const nextManifest = makeManifest(
      'v-after-rotate',
      serverKey2.privateKey,
      'srv-2',
      [{ kid: 'srv-2', jwk: serverKey2.jwk }]
    );
    expect(signer.verifyServerManifest(nextManifest)).toBe(true);

    const signerReloaded = new SignerManager(mockKeyStore, clock, 'dev-pin-1', 'tok-1', storage);
    await signerReloaded.loadPinnedKeys(storage);
    expect(signerReloaded.verifyServerManifest(nextManifest)).toBe(true);
    expect(signerReloaded.verifyServerManifest(evilManifest)).toBe(false);
  });

  it('SEC-T34: menolak command audiens salah, kedaluwarsa, replay command_id, serta manifest rollback serial lama', async () => {
    const { adapter: storage } = createMemStorage();
    let nowMs = 1_765_000_000_000;
    const clock = new ClockManager(() => nowMs);
    const signer = new SignerManager(mockKeyStore, clock, 'dev-target-1', 'tok-1', storage);
    await signer.pinServerSigningKeys([{ kid: 'srv-1', jwk: serverKey1.jwk }], storage);

    // 1. Command valid pertama kali -> DITERIMA
    const cmdOk = signCommandObject(
      serverKey1.privateKey,
      {
        cmd: 'cmd.reload',
        command_id: 'cmd-uuid-001',
        device_id: 'dev-target-1',
        expires_at: nowMs + 60_000
      },
      'srv-1'
    );
    expect(signer.verifyServerCommand(cmdOk)).toBe(true);

    // 2. Replay command_id yang sama -> WAJIB DITOLAK
    expect(signer.verifyServerCommand(cmdOk)).toBe(false);

    // 3. Audiens device_id salah -> WAJIB DITOLAK
    const cmdWrongAud = signCommandObject(
      serverKey1.privateKey,
      {
        cmd: 'cmd.reload',
        command_id: 'cmd-uuid-002',
        device_id: 'dev-OTHER',
        expires_at: nowMs + 60_000
      },
      'srv-1'
    );
    expect(signer.verifyServerCommand(cmdWrongAud)).toBe(false);

    // 4. Command kedaluwarsa -> WAJIB DITOLAK
    const cmdExpired = signCommandObject(
      serverKey1.privateKey,
      {
        cmd: 'cmd.reload',
        command_id: 'cmd-uuid-003',
        device_id: 'dev-target-1',
        expires_at: nowMs - 1000
      },
      'srv-1'
    );
    expect(signer.verifyServerCommand(cmdExpired)).toBe(false);

    // 5. Manifest serial monoton (SC-07): serial 10 diterima, lalu serial 9 (rollback) ditolak!
    const m10 = makeManifest('v10', serverKey1.privateKey, 'srv-1', [{ kid: 'srv-1', jwk: serverKey1.jwk }], {
      serial: 10
    });
    const m9 = makeManifest('v9', serverKey1.privateKey, 'srv-1', [{ kid: 'srv-1', jwk: serverKey1.jwk }], {
      serial: 9
    });
    expect(signer.verifyServerManifest(m10)).toBe(true);
    expect(signer.verifyServerManifest(m9)).toBe(false);
  });

  it('T-25: SyncEngine menolak manifest bertanda tangan terubah 1 bit (manifest_reject) dan tetap menayangkan manifest lama', async () => {
    const { adapter: storage } = createMemStorage();
    const clock = new ClockManager();
    const signer = new SignerManager(mockKeyStore, clock, 'dev-t25', 'tok-t25', storage);
    await signer.pinServerSigningKeys([{ kid: 'srv-1', jwk: serverKey1.jwk }], storage);

    const validV1 = makeManifest('v1-good', serverKey1.privateKey, 'srv-1', [
      { kid: 'srv-1', jwk: serverKey1.jwk }
    ]);
    const validV2 = makeManifest('v2-tampered', serverKey1.privateKey, 'srv-1', [
      { kid: 'srv-1', jwk: serverKey1.jwk }
    ]);
    // Ubah 1 bit pada isi manifest setelah ditandatangani
    const tamperedV2: Manifest = {
      ...validV2,
      screen: { ...validV2.screen, name: 'Lobbi' }
    };

    const events: any[] = [];
    let current = validV1;
    const net = {
      fetch: async () => ({
        status: 200,
        headers: { etag: `W/"${current.version}"` },
        json: async () => current,
        text: async () => JSON.stringify(current),
        arrayBuffer: async () => new ArrayBuffer(0)
      }),
      createWebSocket: () => ({})
    };

    const sync = new SyncEngine(
      net as any,
      storage,
      signer,
      { recordEvent: async (kind: string, detail: any) => events.push({ kind, detail }) } as any,
      'https://cms.local',
      {},
      clock
    );

    expect(await sync.syncManifest()).toBe(true);
    expect(sync.getActiveManifest()?.version).toBe('v1-good');

    current = tamperedV2;
    expect(await sync.syncManifest()).toBe(false);
    expect(sync.getActiveManifest()?.version).toBe('v1-good');
    expect(events.some((e) => e.kind === 'manifest_reject')).toBe(true);
  });
});
