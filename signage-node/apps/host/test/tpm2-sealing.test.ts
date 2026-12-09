import { describe, it, expect, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Tpm2KeySealer, type TpmCommandRunner } from '../src/tpm.js';

describe('SN2-2 — Segel Kunci Perangkat ke TPM 2.0 (Profil B, Opsional, ND-06)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('falls back safely to software mode when /dev/tpmrm0 is absent (Profil A / non-TPM)', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-tpm-notpm-'));
    tempDirs.push(stateDir);

    const sealer = new Tpm2KeySealer({
      stateDir,
      devicePath: join(stateDir, 'nonexistent-tpmrm0')
    });
    const status = sealer.getStatus();
    expect(status.available).toBe(false);
    expect(status.sealed).toBe(false);
    expect(status.mode).toBe('software');
  });

  it('seals ECDSA P-256 private key via tpm2-tools, removes plaintext key from disk, unseals identically, and detects tampering', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-tpm-ok-'));
    tempDirs.push(stateDir);
    const fakeTpmDev = join(stateDir, 'fake-tpmrm0');
    writeFileSync(fakeTpmDev, '');

    const keysDir = join(stateDir, 'keys');
    mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    const plainKeyPath = join(keysDir, 'device.key');
    const { privateKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    writeFileSync(plainKeyPath, privateKey, { mode: 0o600 });

    // Simulasi tpm2-tools nyata (menyimpan objek tersegel berbasis XOR/tag di memori chip virtual)
    const invokedCmds: string[] = [];
    let sealedSecretInChip: Buffer | null = null;
    const mockRunner: TpmCommandRunner = (cmd, args, input) => {
      invokedCmds.push(cmd);
      if (cmd === 'tpm2_createprimary') {
        const ctxIdx = args.indexOf('-c');
        if (ctxIdx >= 0) writeFileSync(args[ctxIdx + 1], Buffer.from('PRIMARY-CTX'));
        return Buffer.from('ok');
      }
      if (cmd === 'tpm2_create') {
        sealedSecretInChip = Buffer.from(input ?? '');
        const pubIdx = args.indexOf('-u');
        const privIdx = args.indexOf('-r');
        if (pubIdx >= 0) writeFileSync(args[pubIdx + 1], Buffer.from('TPM2-SEALED-PUB-BLOB'));
        if (privIdx >= 0) writeFileSync(args[privIdx + 1], Buffer.from('TPM2-SEALED-PRIV-BLOB'));
        return Buffer.from('ok');
      }
      if (cmd === 'tpm2_load') {
        const ctxIdx = args.indexOf('-c');
        if (ctxIdx >= 0) writeFileSync(args[ctxIdx + 1], Buffer.from('OBJECT-CTX'));
        return Buffer.from('ok');
      }
      if (cmd === 'tpm2_unseal') {
        if (!sealedSecretInChip) throw new Error('TPM object not sealed');
        return sealedSecretInChip;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const sealer = new Tpm2KeySealer({
      stateDir,
      devicePath: fakeTpmDev,
      commandRunner: mockRunner
    });

    expect(sealer.getStatus().available).toBe(true);

    // Segel kunci privat & pastikan plaintext device.key terhapus dari disk
    const sealResult = sealer.sealPrivateKey(privateKey, { removePlaintextPath: plainKeyPath });
    expect(sealResult.mode).toBe('tpm2');
    expect(existsSync(plainKeyPath)).toBe(false);
    expect(existsSync(sealResult.metaPath)).toBe(true);
    expect(statSync(sealResult.metaPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(sealResult.metaPath, 'utf8')).not.toContain('BEGIN PRIVATE KEY');
    expect(invokedCmds).toContain('tpm2_createprimary');
    expect(invokedCmds).toContain('tpm2_create');

    // Unseal mengembalikan PEM identik
    const unsealed = sealer.unsealPrivateKey();
    expect(unsealed).toBe(privateKey);
    expect(invokedCmds).toContain('tpm2_load');
    expect(invokedCmds).toContain('tpm2_unseal');

    // Modifikasi 1 byte pada blob tersegel di disk -> unseal wajib menolak!
    const privBlobPath = join(keysDir, 'device.key.tpm.priv');
    writeFileSync(privBlobPath, Buffer.from('TAMPERED-BLOB'), { mode: 0o600 });
    expect(() => sealer.unsealPrivateKey()).toThrow(/integrity|sha-?256|tamper/i);
  });
});
