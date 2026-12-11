import type {
  NetAdapter,
  KeyStoreAdapter,
  StorageAdapter,
  DeviceInfoAdapter
} from '@signage/player-core';
import type { Capabilities } from '@signage/protocol';
import { derToP1363, base64UrlEncode, base64UrlDecode } from '@signage/protocol';
import { p256 } from '@noble/curves/nist.js';

export class WebNetAdapter implements NetAdapter {
  async fetch(url: string, init?: RequestInit) {
    let res: Response;
    const isCrossOriginInBrowser = (() => {
      if (typeof window === 'undefined' || !window.location?.origin) return false;
      try {
        const parsed = new URL(url, window.location.origin);
        return (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          parsed.origin !== window.location.origin
        );
      } catch {
        return false;
      }
    })();

    // Pada mode dev/preview Vite (lintas-origin mis. :5174 -> :3000), arahkan lewat /__dev_proxy same-origin
    // agar tidak diblokir CORS browser sementara signage-server tetap menonaktifkan CORS (SV-07).
    if (isCrossOriginInBrowser) {
      const method = (init?.method || 'GET').toUpperCase();
      const forwardHeaders: Record<string, string> = {};
      if (init?.headers) {
        if (init.headers instanceof Headers) {
          init.headers.forEach((v, k) => {
            forwardHeaders[k] = v;
          });
        } else if (Array.isArray(init.headers)) {
          for (const [k, v] of init.headers) {
            forwardHeaders[k] = v;
          }
        } else {
          for (const [k, v] of Object.entries(init.headers)) {
            if (v !== undefined) forwardHeaders[k] = String(v);
          }
        }
      }

      const proxyHeaders: Record<string, string> = {
        'X-Signage-Target-Url': url,
        'X-Signage-Target-Method': method
      };
      if (Object.keys(forwardHeaders).length > 0) {
        proxyHeaders['X-Signage-Target-Headers'] = JSON.stringify(forwardHeaders);
      }

      const proxyRes = await window.fetch('/__dev_proxy', {
        method: 'POST',
        headers: proxyHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : (init?.body ?? undefined)
      });

      if (proxyRes.headers.get('x-signage-proxy-error') === '1') {
        let msg = `Proxy error (HTTP ${proxyRes.status})`;
        try {
          const errJson = await proxyRes.json();
          if (errJson?.error) msg = errJson.error;
        } catch {}
        throw new Error(msg);
      }
      res = proxyRes;
    } else {
      res = await window.fetch(url, init);
    }

    const headersMap: Record<string, string> = {};
    res.headers.forEach((val, key) => {
      headersMap[key.toLowerCase()] = val;
    });

    return {
      status: res.status,
      headers: headersMap,
      json: () => res.json(),
      text: () => res.text(),
      arrayBuffer: () => res.arrayBuffer()
    };
  }

  createWebSocket(url: string, protocols?: string | string[]) {
    if (typeof window !== 'undefined' && window.location?.host) {
      try {
        const parsed = new URL(url);
        if (
          (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
          parsed.pathname === '/ws/player' &&
          parsed.host !== window.location.host
        ) {
          const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
          return new window.WebSocket(
            `${wsProto}//${window.location.host}/__dev_ws_proxy?target=${encodeURIComponent(url)}`,
            protocols
          );
        }
      } catch {
        // fallback ke URL asli
      }
    }
    return new window.WebSocket(url, protocols);
  }
}

export class WebKeyStoreAdapter implements KeyStoreAdapter {
  private keyPair: CryptoKeyPair | null = null;
  private fallbackSecretKey: Uint8Array | null = null;
  private cachedPublicKeyJwk: JsonWebKey | null = null;

  async init() {
    if (this.keyPair || this.fallbackSecretKey) return;

    const hasSubtle = typeof window !== 'undefined' && !!window.crypto && !!window.crypto.subtle;

    // 1. Try restoring from localStorage
    try {
      const saved = localStorage.getItem('device_key_pair_jwk');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.publicKey) {
          this.cachedPublicKeyJwk = parsed.publicKey;
        }

        // If WebCrypto is available and privateKey is present
        if (hasSubtle && parsed.privateKey && parsed.publicKey) {
          try {
            const privKey = await window.crypto.subtle.importKey(
              'jwk',
              parsed.privateKey,
              { name: 'ECDSA', namedCurve: 'P-256' },
              true,
              ['sign']
            );
            const pubKey = await window.crypto.subtle.importKey(
              'jwk',
              parsed.publicKey,
              { name: 'ECDSA', namedCurve: 'P-256' },
              true,
              ['verify']
            );
            this.keyPair = { privateKey: privKey, publicKey: pubKey };
            return;
          } catch (importErr) {
            console.warn('WebCrypto importKey failed, attempting fallback restore:', importErr);
          }
        }

        // If fallback secret key is stored (d parameter in JWK)
        if (parsed.privateKey && parsed.privateKey.d) {
          this.fallbackSecretKey = base64UrlDecode(parsed.privateKey.d);
          return;
        }
      }
    } catch (e) {
      console.warn('Failed to load saved key pair, generating new one:', e);
    }

    // 2. Generate new key pair
    if (hasSubtle) {
      try {
        this.keyPair = await window.crypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign', 'verify']
        );

        const privJwk = await window.crypto.subtle.exportKey('jwk', this.keyPair.privateKey);
        const pubJwk = await window.crypto.subtle.exportKey('jwk', this.keyPair.publicKey);
        this.cachedPublicKeyJwk = pubJwk;

        localStorage.setItem(
          'device_key_pair_jwk',
          JSON.stringify({
            privateKey: privJwk,
            publicKey: pubJwk
          })
        );
        return;
      } catch (genErr) {
        console.warn('WebCrypto generateKey failed, falling back to pure-JS ECDSA P-256:', genErr);
      }
    }

    // 3. Fallback: Generate via pure-JS @noble/curves NIST P-256
    // Works reliably in non-secure contexts (HTTP, IP addresses, WebViews)
    const key = p256.keygen();
    this.fallbackSecretKey = key.secretKey;
    const pubUncompressed = p256.getPublicKey(key.secretKey, false); // 65 bytes
    const x = pubUncompressed.slice(1, 33);
    const y = pubUncompressed.slice(33, 65);

    const pubJwk: JsonWebKey = {
      kty: 'EC',
      crv: 'P-256',
      x: base64UrlEncode(x),
      y: base64UrlEncode(y)
    };
    const privJwk: JsonWebKey = {
      ...pubJwk,
      d: base64UrlEncode(key.secretKey)
    };
    this.cachedPublicKeyJwk = pubJwk;

    try {
      localStorage.setItem(
        'device_key_pair_jwk',
        JSON.stringify({
          privateKey: privJwk,
          publicKey: pubJwk
        })
      );
    } catch (persistErr) {
      console.warn('Failed to persist fallback key pair:', persistErr);
    }
  }

  async clearKeys() {
    this.keyPair = null;
    this.fallbackSecretKey = null;
    this.cachedPublicKeyJwk = null;
    localStorage.removeItem('device_key_pair_jwk');
  }

  async getPublicKeyJwk(): Promise<JsonWebKey> {
    if (!this.keyPair && !this.fallbackSecretKey) {
      await this.init();
    }
    if (this.cachedPublicKeyJwk) {
      return this.cachedPublicKeyJwk;
    }
    if (this.keyPair && window.crypto?.subtle) {
      this.cachedPublicKeyJwk = await window.crypto.subtle.exportKey('jwk', this.keyPair.publicKey);
      return this.cachedPublicKeyJwk;
    }
    throw new Error('Key pair initialization failed: no public key available');
  }

  async signP1363(data: string | Uint8Array): Promise<string> {
    if (!this.keyPair && !this.fallbackSecretKey) {
      await this.init();
    }
    const encoded = typeof data === 'string' ? new TextEncoder().encode(data) : data;

    // Use WebCrypto if available
    if (this.keyPair && window.crypto?.subtle) {
      try {
        const sig = await window.crypto.subtle.sign(
          { name: 'ECDSA', hash: { name: 'SHA-256' } },
          this.keyPair.privateKey,
          encoded as any
        );
        return base64UrlEncode(new Uint8Array(sig));
      } catch (signErr) {
        console.warn('WebCrypto subtle.sign failed, trying pure-JS fallback:', signErr);
      }
    }

    // Fallback: Pure-JS signing via @noble/curves P-256
    if (this.fallbackSecretKey) {
      const sigBytes = p256.sign(encoded, this.fallbackSecretKey);
      return base64UrlEncode(sigBytes);
    }

    throw new Error('No private key available to sign message');
  }
}

export class WebStorageAdapter implements StorageAdapter {
  private assetBlobs = new Map<string, string>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor() {
    this.initDb();
  }

  private initDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof window === 'undefined' || !window.indexedDB) {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise((resolve) => {
      try {
        const req = window.indexedDB.open('SignageAssetsDB', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('assets')) {
            db.createObjectStore('assets', { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async getItem(key: string): Promise<string | null> {
    return localStorage.getItem(key);
  }

  async setItem(key: string, value: string): Promise<void> {
    localStorage.setItem(key, value);
  }

  async removeItem(key: string): Promise<void> {
    localStorage.removeItem(key);
  }

  async saveAsset(key: string, data: Uint8Array, mime?: string): Promise<string> {
    const blobType = mime || (key.endsWith('.png') ? 'image/png' : 'video/mp4');
    const blob = new Blob([data as any], { type: blobType });
    const url = URL.createObjectURL(blob);
    this.assetBlobs.set(key, url);

    const db = await this.initDb();
    if (db) {
      try {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').put({ key, blob, mime: blobType });
      } catch {}
    }
    return url;
  }

  async getAssetUri(key: string): Promise<string | null> {
    if (this.assetBlobs.has(key)) {
      return this.assetBlobs.get(key)!;
    }
    const db = await this.initDb();
    if (db) {
      try {
        return new Promise((resolve) => {
          const tx = db.transaction('assets', 'readonly');
          const req = tx.objectStore('assets').get(key);
          req.onsuccess = () => {
            if (req.result?.blob) {
              const url = URL.createObjectURL(req.result.blob);
              this.assetBlobs.set(key, url);
              resolve(url);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => resolve(null);
        });
      } catch {
        return null;
      }
    }
    return null;
  }

  async hasAsset(key: string): Promise<boolean> {
    if (this.assetBlobs.has(key)) return true;
    const uri = await this.getAssetUri(key);
    return uri !== null;
  }

  async listAssets(): Promise<string[]> {
    const keys = new Set(this.assetBlobs.keys());
    const db = await this.initDb();
    if (db) {
      try {
        const idbKeys: string[] = await new Promise((resolve) => {
          const tx = db.transaction('assets', 'readonly');
          const req = tx.objectStore('assets').getAllKeys();
          req.onsuccess = () => resolve((req.result as string[]) || []);
          req.onerror = () => resolve([]);
        });
        for (const k of idbKeys) keys.add(k);
      } catch {}
    }
    return Array.from(keys);
  }

  async deleteAsset(key: string): Promise<void> {
    const url = this.assetBlobs.get(key);
    if (url) {
      URL.revokeObjectURL(url);
      this.assetBlobs.delete(key);
    }
    const db = await this.initDb();
    if (db) {
      try {
        const tx = db.transaction('assets', 'readwrite');
        tx.objectStore('assets').delete(key);
      } catch {}
    }
  }
}

export class WebDeviceInfoAdapter implements DeviceInfoAdapter {
  getCapabilities(): Capabilities {
    return {
      codecs: ['h264'],
      max_resolution: [window.innerWidth, window.innerHeight],
      audio_out: 'analog',
      hls: true,
      webrtc: false,
      service_worker: false,
      wake_lock: 'wakeLock' in navigator,
      mediacaps: { h264_1080: 'smooth' }
    };
  }

  getPlatform(): string {
    return navigator.platform || 'web-browser';
  }

  getMode(): string {
    return 'browser';
  }

  getAppVersion(): string {
    return '1.0.0-web';
  }

  async getFreeBytes(): Promise<number> {
    return 1000000000;
  }

  async getCpuUsage(): Promise<number> {
    return 5;
  }

  async getMemoryUsage(): Promise<number> {
    return 15;
  }
}
