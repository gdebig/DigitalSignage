import { type Manifest, type SigningKeyInfo } from '@signage/protocol';
export declare class KeyService {
    private kid;
    private privateKeyPem;
    private publicKeyPem;
    private jwk;
    constructor();
    getKeyInfo(): SigningKeyInfo;
    getPublicKeyPem(): string;
    signManifest(manifestWithoutSig: Omit<Manifest, 'sig'>): Manifest;
    signCommand<T extends Record<string, any>>(cmdWithoutSig: T): T & {
        sig: {
            kid: string;
            alg: 'ES256';
            value: string;
        };
    };
}
//# sourceMappingURL=service.d.ts.map