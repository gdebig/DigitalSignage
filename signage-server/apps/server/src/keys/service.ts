import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import {
  signManifestObject,
  signCommandObject,
  type Manifest,
  type SigningKeyInfo
} from '@signage/protocol';
import { safeJoin } from '../security/safe-join.js';
import { ensureSecureDir, writeSecureFile } from '../security/secrets.js';

interface PersistedSigningKey {
  kid: string;
  privateKeyPem: string;
  publicKeyPem: string;
  jwk: any;
  createdAt: number;
}

export class KeyService {
  private kid!: string;
  private privateKeyPem!: string;
  private publicKeyPem!: string;
  private jwk: any;

  constructor(storageDir?: string) {
    const keyFile = storageDir ? safeJoin(storageDir, 'signing-key.json') : null;

    if (keyFile && existsSync(keyFile)) {
      try {
        try {
          chmodSync(keyFile, 0o600);
        } catch {
          // Abaikan pada FS non-POSIX
        }
        const parsed: PersistedSigningKey = JSON.parse(readFileSync(keyFile, 'utf-8'));
        if (parsed.kid && parsed.privateKeyPem && parsed.publicKeyPem && parsed.jwk) {
          this.kid = parsed.kid;
          this.privateKeyPem = parsed.privateKeyPem;
          this.publicKeyPem = parsed.publicKeyPem;
          this.jwk = parsed.jwk;
          return;
        }
      } catch (err) {
        console.warn('[KeyService] Failed to load signing-key.json, generating new keypair:', err);
      }
    }

    this.kid = `srv-key-${Date.now()}`;
    const keys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    this.privateKeyPem = keys.privateKey;
    this.publicKeyPem = keys.publicKey;

    // Build JWK representation
    const keyObj = createPublicKey(keys.publicKey);
    this.jwk = keyObj.export({ format: 'jwk' });

    if (storageDir && keyFile) {
      try {
        ensureSecureDir(storageDir);
        const payload: PersistedSigningKey = {
          kid: this.kid,
          privateKeyPem: this.privateKeyPem,
          publicKeyPem: this.publicKeyPem,
          jwk: this.jwk,
          createdAt: Date.now()
        };
        writeSecureFile(keyFile, JSON.stringify(payload, null, 2));
      } catch (err) {
        console.warn('[KeyService] Failed to persist signing-key.json:', err);
      }
    }
  }

  getKeyInfo(): SigningKeyInfo {
    return {
      kid: this.kid,
      jwk: this.jwk
    };
  }

  getPublicKeyPem(): string {
    return this.publicKeyPem;
  }

  signManifest(manifestWithoutSig: Omit<Manifest, 'sig'>): Manifest {
    return signManifestObject(this.privateKeyPem, manifestWithoutSig, this.kid);
  }

  signCommand<T extends Record<string, any>>(cmdWithoutSig: T): T & { sig: { kid: string; alg: 'ES256'; value: string } } {
    return signCommandObject(this.privateKeyPem, cmdWithoutSig, this.kid);
  }
}
