import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { signManifestObject, type Manifest } from '../packages/protocol/src/index.js';
import {
  ClockManager,
  SignerManager,
  SyncEngine,
  TelemetryManager,
  type NetAdapter,
  type FetchResponse
} from '../packages/player-core/src/index.js';
import { createHostServer, type HostServerInstance } from '../apps/host/src/server.js';
import {
  HostKeyStoreAdapter,
  HostStorageAdapter
} from '../apps/web/src/adapters/host.js';

const DEPLOY_DIR = fileURLToPath(new URL('../deploy/linux', import.meta.url));
const INSTALL_SCRIPT = resolve(DEPLOY_DIR, 'install-autostart.sh');
const MAINTENANCE_SCRIPT = resolve(DEPLOY_DIR, 'signage-maintenance');

describe('N1-9 — Profil Root Read-Only (Profil A, SDD §10.12) & T-16 (10× Putus Daya)', () => {
  const tempDirs: string[] = [];
  const hosts: HostServerInstance[] = [];

  afterEach(async () => {
    for (const h of hosts.splice(0)) {
      await h.stop();
    }
    for (const d of tempDirs.splice(0)) {
      try {
        // Pulihkan izin bila ada direktori read-only sebelum dihapus
        chmodSync(d, 0o755);
      } catch {
        // ignore
      }
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('provides executable signage-maintenance (on|off|status) with 60-min auto-off timer and SSH toggle (ND-02)', () => {
    expect(existsSync(MAINTENANCE_SCRIPT)).toBe(true);
    const mode = statSync(MAINTENANCE_SCRIPT).mode;
    expect(mode & 0o111).not.toBe(0);
    execFileSync('bash', ['-n', MAINTENANCE_SCRIPT]);

    const workDir = mkdtempSync(join(tmpdir(), 'signage-n1-9-maint-'));
    tempDirs.push(workDir);
    const fakeBin = join(workDir, 'bin');
    const stateDir = join(workDir, 'state');
    const logFile = join(workDir, 'calls.log');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const fakeSystemctl = join(fakeBin, 'systemctl');
    writeFileSync(
      fakeSystemctl,
      `#!/usr/bin/env bash\necho "systemctl $*" >> "${logFile}"\nexit 0\n`,
      { mode: 0o755 }
    );
    const fakeSystemdRun = join(fakeBin, 'systemd-run');
    writeFileSync(
      fakeSystemdRun,
      `#!/usr/bin/env bash\necho "systemd-run $*" >> "${logFile}"\nexit 0\n`,
      { mode: 0o755 }
    );

    const env = {
      ...process.env,
      SIGNAGE_MAINTENANCE_STATE_DIR: stateDir,
      SIGNAGE_SYSTEMCTL_BIN: fakeSystemctl,
      SIGNAGE_SYSTEMD_RUN_BIN: fakeSystemdRun,
      SIGNAGE_ALLOW_NON_ROOT_TEST: '1'
    };

    const stInitial = spawnSync('bash', [MAINTENANCE_SCRIPT, 'status'], { env, encoding: 'utf8' });
    expect(stInitial.status).toBe(0);
    expect(stInitial.stdout).toMatch(/inactive/i);

    const onRes = spawnSync('bash', [MAINTENANCE_SCRIPT, 'on'], { env, encoding: 'utf8' });
    expect(onRes.status, onRes.stderr).toBe(0);
    expect(onRes.stdout).toMatch(/aktif|active/i);

    const stActive = spawnSync('bash', [MAINTENANCE_SCRIPT, 'status'], { env, encoding: 'utf8' });
    expect(stActive.status).toBe(0);
    expect(stActive.stdout).toMatch(/active/i);

    const offRes = spawnSync('bash', [MAINTENANCE_SCRIPT, 'off'], { env, encoding: 'utf8' });
    expect(offRes.status, offRes.stderr).toBe(0);

    const stFinal = spawnSync('bash', [MAINTENANCE_SCRIPT, 'status'], { env, encoding: 'utf8' });
    expect(stFinal.status).toBe(0);
    expect(stFinal.stdout).toMatch(/inactive/i);

    const calls = readFileSync(logFile, 'utf8');
    expect(calls).toMatch(/systemctl start ssh/);
    expect(calls).toMatch(/systemd-run .*--on-active=60m/);
    expect(calls).toMatch(/systemctl stop ssh/);
  });

  it('install-autostart.sh verifies all writable paths are inside /var/lib/signage, installs signage-maintenance, and applies --overlay strictly last', () => {
    execFileSync('bash', ['-n', INSTALL_SCRIPT]);
    const res = spawnSync(
      'bash',
      [
        INSTALL_SCRIPT,
        '--dry-run',
        '--server-url',
        'https://192.168.1.10',
        '--ca-fingerprint',
        'b'.repeat(64),
        '--data-partition',
        '/dev/mmcblk0p3',
        '--overlay'
      ],
      { encoding: 'utf8' }
    );
    expect(res.status, res.stderr).toBe(0);
    const out = res.stdout;
    expect(out).toContain('signage-maintenance');
    expect(out).toContain('/var/lib/signage');
    expect(out).toMatch(/verifikasi.*\/var\/lib\/signage/i);

    const verifyIdx = out.search(/verifikasi.*\/var\/lib\/signage/i);
    const overlayIdx = out.indexOf('[TERAKHIR] Mengaktifkan root read-only overlayfs');
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(overlayIdx).toBeGreaterThan(verifyIdx);
  });

  it('T-16: survives 10 sudden power-loss interruptions during download & manifest activation under read-only app root without corruption and with intact identity', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'signage-n1-9-t16-'));
    tempDirs.push(workDir);
    const roWebDist = join(workDir, 'ro-web-dist');
    const stateDir = join(workDir, 'var-lib-signage');
    mkdirSync(roWebDist, { recursive: true });
    writeFileSync(join(roWebDist, 'index.html'), '<html><head></head><body>RO Root OK</body></html>');
    // Simulasikan root aplikasi read-only (0555)
    chmodSync(roWebDist, 0o555);
    tempDirs.push(roWebDist);

    const serverKeys = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const serverJwk = createPublicKey(serverKeys.publicKey).export({ format: 'jwk' }) as JsonWebKey;

    const payloadA = Buffer.alloc(128 * 1024, 0x41);
    const shaA = createHash('sha256').update(payloadA).digest('hex');
    const payloadB = Buffer.alloc(160 * 1024, 0x42);
    const shaB = createHash('sha256').update(payloadB).digest('hex');

    const makeManifest = (version: string, serial: number, sha: string, size: number, url: string): Manifest =>
      signManifestObject(
        serverKeys.privateKey,
        {
          version,
          serial,
          screen: { name: 'Node-T16', orientation: 'landscape', timezone: 'Asia/Jakarta' },
          root: 'pl-root',
          items: {
            'pl-root': { id: 'pl-root', type: 'playlist', children: ['i1'], priority: 10 },
            i1: { id: 'i1', type: 'image', asset_id: 'a1', duration_ms: 5000, priority: 10 }
          },
          assets: {
            a1: { url, sha256: sha, size, mime: 'image/jpeg' }
          },
          pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
          policy: {
            domain_allowlist: [],
            heartbeat_s: 30,
            download_parallel: 1,
            download_window: null,
            volume: 80,
            free_space_min: '10%'
          },
          keys: [{ kid: 'srv-t16', jwk: serverJwk }]
        } as any,
        'srv-t16'
      );

    const mV1 = makeManifest('v1', 1, shaA, payloadA.length, '/media/a.jpg');
    const mV2 = makeManifest('v2', 2, shaB, payloadB.length, '/media/b.jpg');

    // Boot awal: tulis identitas, kunci, dan aktivasi v1 lengkap
    let host = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir: roWebDist });
    hosts.push(host);
    let addr = await host.start();
    let baseUrl = `http://127.0.0.1:${addr.port}`;

    let keyStore = new HostKeyStoreAdapter({ baseUrl, hostToken: host.hostToken });
    const initialPubJwk = await keyStore.getPublicKeyJwk();
    let storage = new HostStorageAdapter({ baseUrl, hostToken: host.hostToken });

    const identityPayload = {
      serverUrl: 'https://cms.internal',
      caFingerprint: 'a'.repeat(64),
      nodeName: 'Node-T16',
      deviceId: 'dev-t16-01',
      deviceToken: 'tok-t16-secret-value'
    };
    await storage.setItem('player_config', JSON.stringify(identityPayload));

    const makeMockNet = (activeManifest: Manifest, failOnByteOffset?: number): NetAdapter => ({
      async fetch(url, init): Promise<FetchResponse> {
        if (url.endsWith('/api/v1/player/manifest')) {
          return {
            ok: true,
            status: 200,
            headers: { etag: `W/"${activeManifest.version}"` },
            text: async () => JSON.stringify(activeManifest),
            json: async () => activeManifest,
            arrayBuffer: async () => new ArrayBuffer(0)
          };
        }
        const buf = url.includes('/media/a.jpg') ? payloadA : payloadB;
        const range = init?.headers?.['Range'] || init?.headers?.['range'];
        if (range && range.startsWith('bytes=')) {
          const [s, e] = range.slice(6).split('-').map(Number);
          if (failOnByteOffset !== undefined && s >= failOnByteOffset) {
            throw new Error('Simulated sudden power loss during download');
          }
          const sub = buf.subarray(s, Math.min(e + 1, buf.length));
          return {
            ok: true,
            status: 206,
            headers: { 'content-range': `bytes ${s}-${s + sub.length - 1}/${buf.length}` },
            text: async () => '',
            json: async () => ({}),
            arrayBuffer: async () => sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength)
          };
        }
        return {
          ok: true,
          status: 200,
          headers: {},
          text: async () => '',
          json: async () => ({}),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        };
      },
      createWebSocket() {
        throw new Error('Not needed');
      }
    });

    const createSync = (net: NetAdapter, ks: HostKeyStoreAdapter, st: HostStorageAdapter) => {
      const clock = new ClockManager();
      const signer = new SignerManager(ks, clock, 'dev-t16-01', 'tok-t16-secret-value');
      signer.setServerSigningKeys([{ kid: 'srv-t16', jwk: serverJwk }]);
      const telemetry = new TelemetryManager(
        net,
        st,
        signer,
        {
          getPlatform: () => 'linux',
          getMode: () => 'host',
          getAppVersion: () => '1.0.0',
          getCapabilities: () => ({ video: ['h264'], max_resolution: '1920x1080' }),
          getMetrics: async () => ({ cpu: 5, mem: 10, free_bytes: 1024 * 1024 * 1024 })
        },
        'https://cms.internal'
      );
      return new SyncEngine(net, st, signer, telemetry, 'https://cms.internal', {}, clock, {
        chunkSizeBytes: 32 * 1024,
        chunkMaxRetries: 0,
        chunkRetryBaseMs: 1,
        assetMaxAttempts: 1
      });
    };

    // Aktivasi v1 berhasil
    const syncInit = createSync(makeMockNet(mV1), keyStore, storage);
    expect(await syncInit.syncManifest()).toBe(true);
    expect(syncInit.getActiveManifest()?.version).toBe('v1');

    // Simulasi 10× cabut daya mendadak saat unduh v2 / aktivasi
    for (let cycle = 1; cycle <= 10; cycle++) {
      // Mulai unduhan v2 yang terputus di tengah jalan (putus daya saat unduh)
      const failOffset = (cycle % 4 + 1) * 32 * 1024;
      const syncFail = createSync(makeMockNet(mV2, failOffset), keyStore, storage);
      await syncFail.init();
      await syncFail.syncManifest();

      // Simulasikan berkas sementara / potongan tidak selesai & unclean shutdown lock
      writeFileSync(join(stateDir, 'run', 'running.lock'), String(process.pid));
      writeFileSync(join(stateDir, 'identity.json.tmp'), '{"truncated":');
      if (cycle % 2 === 0) {
        // Simulasikan active.json terpotong saat aktivasi (cadangan .bak tetap valid)
        writeFileSync(join(stateDir, 'manifests', 'active.json'), '{"broken_power_cut":');
      }

      // Matikan host dan boot ulang (cold boot pasca putus daya)
      await host.stop();
      hosts.pop();

      host = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir: roWebDist });
      hosts.push(host);
      addr = await host.start();
      baseUrl = `http://127.0.0.1:${addr.port}`;

      keyStore = new HostKeyStoreAdapter({ baseUrl, hostToken: host.hostToken });
      storage = new HostStorageAdapter({ baseUrl, hostToken: host.hostToken });

      // Identitas & kunci privat WAJIB 100% utuh pada setiap boot ulang
      const pubAfter = await keyStore.getPublicKeyJwk();
      expect(pubAfter).toEqual(initialPubJwk);
      const idAfter = JSON.parse((await storage.getItem('player_config')) || 'null');
      expect(idAfter).toEqual(identityPayload);

      // Manifest valid terakhir (v1) WAJIB tetap pulih & utuh, aset v1 tetap ada
      const syncRecovered = createSync(makeMockNet(mV1), keyStore, storage);
      await syncRecovered.init();
      expect(syncRecovered.getActiveManifest()?.version).toBe('v1');
      expect(await storage.hasAsset(shaA)).toBe(true);
    }

    // Setelah 10× putus daya, koneksi stabil -> v2 selesai diunduh (resume) dan teraktivasi bersih!
    const syncFinal = createSync(makeMockNet(mV2), keyStore, storage);
    await syncFinal.init();
    expect(await syncFinal.syncManifest()).toBe(true);
    expect(syncFinal.getActiveManifest()?.version).toBe('v2');
    expect(await storage.hasAsset(shaB)).toBe(true);
  });
});
