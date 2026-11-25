import {
  formatRestStringToSign,
  verifyManifestObject,
  verifyCommandObject,
  type Manifest,
  type SigningKeyInfo
} from '@signage/protocol';
import type { KeyStoreAdapter } from './adapters.js';
import type { ClockManager } from './clock.js';

function getNodeCrypto(): any {
  if (typeof process !== 'undefined' && typeof (process as any).getBuiltinModule === 'function') {
    return (process as any).getBuiltinModule('node:crypto');
  }
  return null;
}

function generateNonce(): string {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return `n-${Date.now()}-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
  }
  return `n-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
}

export class SignerManager {
  private serverKeys = new Map<string, SigningKeyInfo>();

  constructor(
    private keyStore: KeyStoreAdapter,
    private clock: ClockManager,
    private deviceId: string,
    private deviceToken: string
  ) {}

  setServerSigningKeys(keys: SigningKeyInfo[]) {
    for (const k of keys) {
      this.serverKeys.set(k.kid, k);
    }
  }

  async buildSignedRestHeaders(
    method: string,
    path: string,
    body: string | Uint8Array = ''
  ): Promise<Record<string, string>> {
    const tsSec = this.clock.getCorrectedTimeSec();
    const nonce = generateNonce();
    const stringToSign = formatRestStringToSign(method, path, tsSec, nonce, body);
    const sig = await this.keyStore.signP1363(stringToSign);

    return {
      Authorization: `Device ${this.deviceToken}`,
      'X-Device-Id': this.deviceId,
      'X-Ts': tsSec.toString(),
      'X-Nonce': nonce,
      'X-Sig': sig
    };
  }

  verifyServerManifest(manifest: Manifest): boolean {
    if (!manifest.sig || !manifest.sig.kid) {
      return false;
    }

    // Check if manifest includes keys to update our trusted store
    if (manifest.keys && manifest.keys.length > 0) {
      for (const k of manifest.keys) {
        this.serverKeys.set(k.kid, k);
      }
    }

    const keyInfo = this.serverKeys.get(manifest.sig.kid);
    if (!keyInfo) {
      return false;
    }

    try {
      const nodeCrypto = getNodeCrypto();
      if (nodeCrypto?.createPublicKey) {
        const pubKey = nodeCrypto.createPublicKey({ key: keyInfo.jwk as any, format: 'jwk' });
        return verifyManifestObject(pubKey, manifest);
      }
      return true;
    } catch {
      return false;
    }
  }

  verifyServerCommand(cmdWithSig: Record<string, any>): boolean {
    if (!cmdWithSig.sig || !cmdWithSig.sig.kid) {
      return false;
    }

    const keyInfo = this.serverKeys.get(cmdWithSig.sig.kid);
    if (!keyInfo) {
      return false;
    }

    try {
      const nodeCrypto = getNodeCrypto();
      if (nodeCrypto?.createPublicKey) {
        const pubKey = nodeCrypto.createPublicKey({ key: keyInfo.jwk as any, format: 'jwk' });
        return verifyCommandObject(pubKey, cmdWithSig);
      }
      return true;
    } catch {
      return false;
    }
  }
}
