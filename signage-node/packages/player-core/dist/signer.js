import { formatRestStringToSign, verifyManifestObject, verifyCommandObject } from '@signage/protocol';
function getNodeCrypto() {
    if (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function') {
        return process.getBuiltinModule('node:crypto');
    }
    return null;
}
function generateNonce() {
    if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
        const bytes = new Uint8Array(8);
        globalThis.crypto.getRandomValues(bytes);
        return `n-${Date.now()}-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
    }
    return `n-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
}
export class SignerManager {
    keyStore;
    clock;
    deviceId;
    deviceToken;
    serverKeys = new Map();
    constructor(keyStore, clock, deviceId, deviceToken) {
        this.keyStore = keyStore;
        this.clock = clock;
        this.deviceId = deviceId;
        this.deviceToken = deviceToken;
    }
    setServerSigningKeys(keys) {
        for (const k of keys) {
            this.serverKeys.set(k.kid, k);
        }
    }
    async buildSignedRestHeaders(method, path, body = '') {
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
    verifyServerManifest(manifest) {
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
                const pubKey = nodeCrypto.createPublicKey({ key: keyInfo.jwk, format: 'jwk' });
                return verifyManifestObject(pubKey, manifest);
            }
            return true;
        }
        catch {
            return false;
        }
    }
    verifyServerCommand(cmdWithSig) {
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
                const pubKey = nodeCrypto.createPublicKey({ key: keyInfo.jwk, format: 'jwk' });
                return verifyCommandObject(pubKey, cmdWithSig);
            }
            return true;
        }
        catch {
            return false;
        }
    }
}
//# sourceMappingURL=signer.js.map