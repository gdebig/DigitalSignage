import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { verifyP1363 } from '@signage/protocol';
import { createHostServer } from '../src/server.js';
import { sendSdNotify } from '../src/sd-notify.js';
import {
  HostDeviceInfoAdapter,
  HostKeyStoreAdapter,
  HostStorageAdapter,
  migrateLegacyLocalStorageToHost
} from '../../web/src/adapters/host.js';

function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function createFakeLocalStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    }
  };
}

describe('N1-1 — Kerangka apps/host (DEC-004/005/007, T-26, T-27, ND-10, SEC-T33/T36/T37)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempWebDist(): string {
    const distDir = mkdtempSync(join(tmpdir(), 'signage-host-dist-'));
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }));
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><head><title>Player</title></head><body><div id="app"></div></body></html>'
    );
    writeFileSync(join(distDir, 'fallback.html'), '<!doctype html><html><body>FALLBACK</body></html>');
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("ok");');
    return distDir;
  }

  it('T-27: menolak pengikatan host non-loopback dan hanya mengikat 127.0.0.1', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-host-loopback-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const webDistDir = makeTempWebDist();

    expect(() =>
      createHostServer({ host: '0.0.0.0', port: 0, stateDir, webDistDir })
    ).toThrow(/loopback|127\.0\.0\.1/i);
    expect(() =>
      createHostServer({ host: '192.168.1.10', port: 0, stateDir, webDistDir })
    ).toThrow(/loopback|127\.0\.0\.1/i);

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr = await host.start();
    cleanups.push(() => host.stop());

    expect(addr.host).toBe('127.0.0.1');
    expect(addr.port).toBeGreaterThan(0);

    const health = await rawHttp(addr.port, 'GET', '/__health', {
      Host: `127.0.0.1:${addr.port}`
    });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, shell: 'host' });
    expect(health.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('ND-10 / SEC-T36 / SEC-T37: menolak Host DNS rebinding, Origin asing, Sec-Fetch-Site cross-site, dan token X-Signage-Host salah', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-host-nd10-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const webDistDir = makeTempWebDist();

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr = await host.start();
    cleanups.push(() => host.stop());

    const goodHeaders = {
      Host: `127.0.0.1:${addr.port}`,
      Origin: `http://127.0.0.1:${addr.port}`,
      'Sec-Fetch-Site': 'same-origin',
      'X-Signage-Host': host.hostToken,
      'Content-Type': 'application/json'
    };

    // 1. DNS rebinding: Host bukan 127.0.0.1:<port>
    const badHost = await rawHttp(
      addr.port,
      'POST',
      '/__sign',
      { ...goodHeaders, Host: `evil.rebind:${addr.port}` },
      JSON.stringify({ data: 'hello' })
    );
    expect(badHost.status).toBe(403);

    // 2. Origin asing (iframe berbeda-origin / CSRF)
    const badOrigin = await rawHttp(
      addr.port,
      'POST',
      '/__sign',
      { ...goodHeaders, Origin: 'https://evil.example' },
      JSON.stringify({ data: 'hello' })
    );
    expect(badOrigin.status).toBe(403);

    // 3. Sec-Fetch-Site: cross-site
    const badFetchSite = await rawHttp(
      addr.port,
      'GET',
      '/__state/identity',
      { ...goodHeaders, 'Sec-Fetch-Site': 'cross-site' }
    );
    expect(badFetchSite.status).toBe(403);

    // 4. Tanpa X-Signage-Host atau token salah
    const noToken = await rawHttp(
      addr.port,
      'POST',
      '/__sign',
      { Host: `127.0.0.1:${addr.port}`, 'Content-Type': 'application/json' },
      JSON.stringify({ data: 'hello' })
    );
    expect(noToken.status).toBe(403);

    const wrongToken = await rawHttp(
      addr.port,
      'GET',
      '/__state/identity',
      { ...goodHeaders, 'X-Signage-Host': '0'.repeat(64) }
    );
    expect(wrongToken.status).toBe(403);

    // 5. Permintaan sah diterima & tanpa CORS
    const okRes = await rawHttp(
      addr.port,
      'POST',
      '/__sign',
      goodHeaders,
      JSON.stringify({ data: 'signed-payload' })
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('T-26 / DEC-007: identitas, KV, dan kunci ECDSA P-256 (0600, .bak recovery) bertahan saat restart host & profil Chromium dihapus', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-host-t26-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const webDistDir = makeTempWebDist();

    const host1 = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr1 = await host1.start();

    const baseUrl1 = `http://127.0.0.1:${addr1.port}`;
    const keyStore1 = new HostKeyStoreAdapter({ baseUrl: baseUrl1, hostToken: host1.hostToken });
    const storage1 = new HostStorageAdapter({ baseUrl: baseUrl1, hostToken: host1.hostToken });
    const info1 = new HostDeviceInfoAdapter();
    expect(info1.getMode()).toBe('host');

    const pubJwk1 = await keyStore1.getPublicKeyJwk();
    expect(pubJwk1.kty).toBe('EC');
    expect(pubJwk1.crv).toBe('P-256');
    expect((pubJwk1 as any).d).toBeUndefined(); // Kunci privat TIDAK PERNAH keluar dari host

    const message = 'GET\n/api/v1/player/manifest\n1735000000\nnonce-1\n';
    const sig = await keyStore1.signP1363(message);
    const pubKeyObj = createPublicKey({ key: pubJwk1 as any, format: 'jwk' });
    expect(verifyP1363(pubKeyObj, message, sig)).toBe(true);

    // Periksa izin berkas 0700 (dir) & 0600 (keys/device.key, identity.json)
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, 'keys', 'device.key')).mode & 0o777).toBe(0o600);

    // Tulis identitas dua kali agar .bak terbuat, plus simpan KV
    const identityV1 = JSON.stringify({
      serverUrl: 'https://cms.local',
      caFingerprint: 'a'.repeat(64),
      deviceId: 'dev-persist-01',
      deviceToken: 'tok-secret-v1'
    });
    const identityV2 = JSON.stringify({
      serverUrl: 'https://cms.local',
      caFingerprint: 'a'.repeat(64),
      deviceId: 'dev-persist-01',
      deviceToken: 'tok-secret-v2'
    });
    await storage1.setItem('player_config', identityV1);
    await storage1.setItem('player_config', identityV2);
    await storage1.setItem('lockout_state', JSON.stringify({ failedAttempts: 2 }));
    expect(statSync(join(stateDir, 'identity.json')).mode & 0o777).toBe(0o600);

    await host1.stop();

    // Simulasikan korupsi identity.json (terpotong) -> host2 harus pulih otomatis dari identity.json.bak
    writeFileSync(join(stateDir, 'identity.json'), '{"broken": true', { mode: 0o600 });

    // Start host2 baru (dan simulasi profil Chromium baru / kosong sama sekali)
    const host2 = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr2 = await host2.start();
    cleanups.push(() => host2.stop());

    const baseUrl2 = `http://127.0.0.1:${addr2.port}`;
    const keyStore2 = new HostKeyStoreAdapter({ baseUrl: baseUrl2, hostToken: host2.hostToken });
    const storage2 = new HostStorageAdapter({ baseUrl: baseUrl2, hostToken: host2.hostToken });

    // Identitas & KV & kunci publik identik bertahan
    const pubJwk2 = await keyStore2.getPublicKeyJwk();
    expect(pubJwk2).toEqual(pubJwk1);

    const recoveredIdentity = await storage2.getItem('player_config');
    expect(recoveredIdentity).toBeTruthy();
    expect(JSON.parse(recoveredIdentity!).deviceId).toBe('dev-persist-01');

    const recoveredKv = await storage2.getItem('lockout_state');
    expect(JSON.parse(recoveredKv!).failedAttempts).toBe(2);

    // Cek penyajian apps/web/dist + injeksi meta shell & token + rute /fallback
    const htmlRes = await rawHttp(addr2.port, 'GET', '/', { Host: `127.0.0.1:${addr2.port}` });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.body).toContain('<meta name="signage-shell" content="host">');
    expect(htmlRes.body).toContain(`<meta name="signage-host-token" content="${host2.hostToken}">`);

    const fallbackRes = await rawHttp(addr2.port, 'GET', '/fallback', {
      Host: `127.0.0.1:${addr2.port}`
    });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body).toContain('FALLBACK');
  });

  it('SEC-T33: migrasi satu kali localStorage -> host menghapus player_config & device_key_pair_jwk dari localStorage', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-host-migrate-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const webDistDir = makeTempWebDist();

    const host = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr = await host.start();
    cleanups.push(() => host.stop());

    const storage = new HostStorageAdapter({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      hostToken: host.hostToken
    });

    const legacyIdentity = JSON.stringify({
      serverUrl: 'https://cms.local',
      deviceId: 'dev-legacy-1',
      deviceToken: 'tok-legacy-secret'
    });
    const fakeLs = createFakeLocalStorage({
      player_config: legacyIdentity,
      device_key_pair_jwk: JSON.stringify({ privateKey: { kty: 'EC', d: 'secret-priv' } })
    });

    const migrated = await migrateLegacyLocalStorageToHost(storage, fakeLs);
    expect(migrated).toBe(true);

    // Identitas sekarang di host, dan localStorage bersih dari rahasia / kunci privat
    expect(await storage.getItem('player_config')).toBe(legacyIdentity);
    expect(fakeLs.getItem('player_config')).toBeNull();
    expect(fakeLs.getItem('device_key_pair_jwk')).toBeNull();

    // Pemanggilan ulang tidak menimpa identitas di host
    fakeLs.setItem('player_config', JSON.stringify({ deviceId: 'should-not-overwrite' }));
    const migratedAgain = await migrateLegacyLocalStorageToHost(storage, fakeLs);
    expect(migratedAgain).toBe(false);
    expect(await storage.getItem('player_config')).toBe(legacyIdentity);
    expect(fakeLs.getItem('player_config')).toBeNull();
  });

  it('sd_notify mengirim READY=1 saat NOTIFY_SOCKET tersedia dan no-op aman saat tidak diset', async () => {
    const sent: string[] = [];
    const ok = await sendSdNotify('READY=1', {
      env: { NOTIFY_SOCKET: '/run/systemd/notify' },
      sender: async (state) => {
        sent.push(state);
        return true;
      }
    });
    expect(ok).toBe(true);
    expect(sent).toEqual(['READY=1']);

    const noop = await sendSdNotify('READY=1', { env: {} });
    expect(noop).toBe(false);
  });
});
