import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { signManifestObject, signCommandObject } from '@signage/protocol';
export class KeyService {
    kid;
    privateKeyPem;
    publicKeyPem;
    jwk;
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
    getKeyInfo() {
        return {
            kid: this.kid,
            jwk: this.jwk
        };
    }
    getPublicKeyPem() {
        return this.publicKeyPem;
    }
    signManifest(manifestWithoutSig) {
        return signManifestObject(this.privateKeyPem, manifestWithoutSig, this.kid);
    }
    signCommand(cmdWithoutSig) {
        return signCommandObject(this.privateKeyPem, cmdWithoutSig, this.kid);
    }
}
//# sourceMappingURL=service.js.map