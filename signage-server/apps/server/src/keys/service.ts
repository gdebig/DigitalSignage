import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import {
  signManifestObject,
  signCommandObject,
  type Manifest,
  type SigningKeyInfo
} from '@signage/protocol';

export class KeyService {
  private kid: string;
  private privateKeyPem: string;
  private publicKeyPem: string;
  private jwk: any;

  constructor() {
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
