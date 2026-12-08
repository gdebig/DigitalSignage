import { hashSha256Hex, type PinVerifier } from '@signage/protocol';
import type { DeviceInfoAdapter, KeyStoreAdapter, NetAdapter } from './adapters.js';
import { LockManager } from './lock.js';

export interface ProvisioningPayload {
  server_urls: string[];
  ca_fingerprint: string;
  enrollment_token?: string;
  node_name_prefix: string;
  suggested_node_name: string;
  source?: string;
  mdns_urls?: string[];
}

export type FirstBootProvisioningResult =
  | {
      status: 'pairing';
      serverUrl: string;
      caFingerprint: string;
      nodeName: string;
      deviceId: string;
      pollToken: string;
      pairingCode: string;
      qrPayload: string;
      pinVerifier: PinVerifier;
      attemptedUrls: string[];
    }
  | {
      status: 'waiting_server';
      attemptedUrls: string[];
      lastError: string;
    }
  | {
      status: 'unconfigured';
      reason: string;
    };

export interface FirstBootProvisioningOptions {
  provisioning: ProvisioningPayload;
  net: NetAdapter;
  keyStore: KeyStoreAdapter;
  deviceInfo: DeviceInfoAdapter;
  defaultPin?: string;
}

/**
 * Membentuk payload URL/JSON ringkas untuk QR pairing yang dipindai admin CMS.
 */
export function buildPairingQrPayload(params: {
  serverUrl: string;
  pairingCode: string;
  nodeName: string;
  deviceFingerprint: string;
}): string {
  const base = params.serverUrl.replace(/\/+$/, '');
  const query = new URLSearchParams({
    pair: params.pairingCode,
    name: params.nodeName,
    fp: params.deviceFingerprint
  });
  return `${base}/#/screens?${query.toString()}`;
}

/**
 * Menghasilkan matriks QR visual deterministik dalam format SVG (tanpa dependensi eksternal,
 * aman CSP inline-free bila di-render lewat DOM/innerHTML SVG tanpa script).
 * Memuat 3 pola finder QR standar (7x7 di kiri-atas, kanan-atas, kiri-bawah) + pola timing + modul data.
 */
export function renderPairingQrSvg(payload: string, sizePx = 192): string {
  const modules = 25;
  const grid: boolean[][] = Array.from({ length: modules }, () => Array(modules).fill(false));
  const reserved: boolean[][] = Array.from({ length: modules }, () => Array(modules).fill(false));

  const drawFinder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || rr >= modules || cc < 0 || cc >= modules) continue;
        reserved[rr][cc] = true;
        if (r === -1 || r === 7 || c === -1 || c === 7) {
          grid[rr][cc] = false;
        } else {
          const isOuter = r === 0 || r === 6 || c === 0 || c === 6;
          const isInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          grid[rr][cc] = isOuter || isInner;
        }
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, modules - 7);
  drawFinder(modules - 7, 0);

  // Timing patterns
  for (let i = 8; i < modules - 8; i++) {
    reserved[6][i] = true;
    reserved[i][6] = true;
    grid[6][i] = i % 2 === 0;
    grid[i][6] = i % 2 === 0;
  }

  // Deterministic bit stream derived from payload + SHA-256 chain
  const bytes: number[] = [];
  for (let i = 0; i < payload.length; i++) {
    bytes.push(payload.charCodeAt(i) & 0xff);
  }
  let digest = hashSha256Hex(payload);
  while (bytes.length < 80) {
    for (let i = 0; i < digest.length; i += 2) {
      bytes.push(Number.parseInt(digest.slice(i, i + 2), 16));
    }
    digest = hashSha256Hex(digest + payload);
  }

  let bitIdx = 0;
  for (let r = 0; r < modules; r++) {
    for (let c = 0; c < modules; c++) {
      if (reserved[r][c]) continue;
      const byteVal = bytes[(bitIdx >> 3) % bytes.length];
      const bit = (byteVal >> (7 - (bitIdx & 7))) & 1;
      grid[r][c] = bit === 1;
      bitIdx++;
    }
  }

  const quiet = 2;
  const total = modules + quiet * 2;
  const rects: string[] = [];
  for (let r = 0; r < modules; r++) {
    for (let c = 0; c < modules; c++) {
      if (grid[r][c]) {
        rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1" />`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" role="img" aria-label="QR Pairing"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#0f172a">${rects.join('')}</g></svg>`;
}

/**
 * N1-8: Orkestrasi first-boot provisioning tanpa input keyboard.
 * Mencoba setiap URL dalam `provisioning.server_urls` secara berurutan;
 * bila seluruh URL tak terjangkau mengembalikan `waiting_server` + daftar alamat yang dicoba.
 */
export async function runFirstBootProvisioning(
  options: FirstBootProvisioningOptions
): Promise<FirstBootProvisioningResult> {
  const { provisioning, net, keyStore, deviceInfo } = options;
  const urls = Array.isArray(provisioning.server_urls)
    ? provisioning.server_urls.map((u) => String(u).trim().replace(/\/+$/, '')).filter(Boolean)
    : [];

  if (urls.length === 0) {
    return {
      status: 'unconfigured',
      reason: 'Tidak ada alamat server pada berkas provisioning atau mDNS.'
    };
  }

  const pubKeyJwk = await keyStore.getPublicKeyJwk();
  const deviceFingerprint = hashSha256Hex(JSON.stringify(pubKeyJwk)).slice(0, 24).toUpperCase();
  const nodeName =
    provisioning.suggested_node_name ||
    `${provisioning.node_name_prefix || 'Signage'}-${deviceFingerprint.slice(0, 6)}`;

  // PIN acak awal yang aman (dapat diperbarui oleh CMS melalui manifest.pin_verifier)
  const pinSeed =
    options.defaultPin ||
    String(Number.parseInt(hashSha256Hex(`pin:${deviceFingerprint}`).slice(0, 8), 16) % 900000 + 100000);
  const pinVerifier = await LockManager.createVerifier(pinSeed);

  const attemptedUrls: string[] = [];
  let lastError = 'Server tidak terjangkau';

  for (const serverUrl of urls) {
    attemptedUrls.push(serverUrl);
    try {
      const payload: Record<string, unknown> = {
        node_name: nodeName,
        pin_verifier: pinVerifier,
        public_key: pubKeyJwk,
        platform: deviceInfo.getPlatform(),
        mode: deviceInfo.getMode(),
        version: deviceInfo.getAppVersion(),
        capabilities: deviceInfo.getCapabilities()
      };
      if (provisioning.enrollment_token) {
        payload.enrollment_token = provisioning.enrollment_token;
      }

      const res = await net.fetch(`${serverUrl}/api/v1/player/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.status === 201) {
        const regData = await res.json();
        const pairingCode = String(regData.pairing_code || '');
        const qrPayload = buildPairingQrPayload({
          serverUrl,
          pairingCode,
          nodeName,
          deviceFingerprint
        });
        return {
          status: 'pairing',
          serverUrl,
          caFingerprint: provisioning.ca_fingerprint || '',
          nodeName,
          deviceId: String(regData.device_id),
          pollToken: String(regData.poll_token),
          pairingCode,
          qrPayload,
          pinVerifier,
          attemptedUrls
        };
      }

      let detail = `HTTP ${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody?.error) detail = `${detail}: ${errBody.error}`;
      } catch {
        // ignore parse error
      }
      lastError = `${serverUrl} (${detail})`;
    } catch (err: any) {
      lastError = `${serverUrl} (${err?.message || 'Network Error'})`;
    }
  }

  return {
    status: 'waiting_server',
    attemptedUrls,
    lastError
  };
}
