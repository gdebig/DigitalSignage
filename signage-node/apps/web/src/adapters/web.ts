import type {
  NetAdapter,
  KeyStoreAdapter,
  StorageAdapter,
  DeviceInfoAdapter
} from '@signage/player-core';
import type { Capabilities } from '@signage/protocol';
import { derToP1363, base64UrlEncode } from '@signage/protocol';

export class WebNetAdapter implements NetAdapter {
  async fetch(url: string, init?: RequestInit) {
    const res = await window.fetch(url, init);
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
    return new window.WebSocket(url, protocols);
  }
}

export class WebKeyStoreAdapter implements KeyStoreAdapter {
  private keyPair: CryptoKeyPair | null = null;

  async init() {
    if (this.keyPair) return;

    try {
      const saved = localStorage.getItem('device_key_pair_jwk');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed.privateKey && parsed.publicKey) {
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
        }
      }
    } catch (e) {
      console.warn('Failed to load saved key pair, generating new one:', e);
    }

    this.keyPair = await window.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true, // extractable to persist across reloads
      ['sign', 'verify']
    );

    try {
      const privJwk = await window.crypto.subtle.exportKey('jwk', this.keyPair.privateKey);
      const pubJwk = await window.crypto.subtle.exportKey('jwk', this.keyPair.publicKey);
      localStorage.setItem('device_key_pair_jwk', JSON.stringify({
        privateKey: privJwk,
        publicKey: pubJwk
      }));
    } catch (e) {
      console.warn('Failed to persist key pair:', e);
    }
  }

  async clearKeys() {
    this.keyPair = null;
    localStorage.removeItem('device_key_pair_jwk');
  }

  async getPublicKeyJwk(): Promise<JsonWebKey> {
    if (!this.keyPair) await this.init();
    return await window.crypto.subtle.exportKey('jwk', this.keyPair!.publicKey);
  }

  async signP1363(data: string | Uint8Array): Promise<string> {
    if (!this.keyPair) await this.init();
    const encoded = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    // WebCrypto ECDSA sign natively outputs IEEE P1363 format (r || s, 64 bytes)
    const sig = await window.crypto.subtle.sign(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      this.keyPair!.privateKey,
      encoded as any
    );
    return base64UrlEncode(new Uint8Array(sig));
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
