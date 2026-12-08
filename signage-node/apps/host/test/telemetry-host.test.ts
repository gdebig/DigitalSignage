import { describe, it, expect, afterEach } from 'vitest';
import {
  appendFileSync,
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
import { createHostServer } from '../src/server.js';
import { HostEventQueue } from '../src/event-queue.js';
import {
  HostDeviceInfoAdapter,
  HostKeyStoreAdapter,
  HostStorageAdapter
} from '../../web/src/adapters/host.js';
import {
  ClockManager,
  SignerManager,
  TelemetryManager
} from '../../../packages/player-core/src/index.js';
import { buildApp } from '../../../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../../../signage-server/apps/server/src/config/index.js';

const WEB_MAIN_TS = resolve(import.meta.dirname, '../../web/src/main.ts');
const TINY_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

describe('N1-7 — Telemetri Nyata (/__sysinfo, /__screenshot) & Antrean Event Persisten (events/queue.jsonl)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempDist() {
    const distDir = mkdtempSync(join(tmpdir(), 'signage-n17-dist-'));
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }));
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body>OK</body></html>');
    return distDir;
  }

  it('/__sysinfo & HostDeviceInfoAdapter membaca statfs, CPU, memori, suhu /sys/class/thermal, uptime; /__screenshot menggantikan kanvas palsu', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-n17-sys-'));
    const thermalDir = mkdtempSync(join(tmpdir(), 'signage-n17-thermal-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(thermalDir, { recursive: true, force: true }));

    // Simulasikan /sys/class/thermal/thermal_zone0/temp = 56300 (56.3 °C)
    mkdirSync(join(thermalDir, 'thermal_zone0'), { recursive: true });
    writeFileSync(join(thermalDir, 'thermal_zone0', 'temp'), '56300\n');

    const host = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      webDistDir: makeTempDist(),
      thermalDir,
      screenshotCapturer: async () => TINY_JPEG_BYTES
    });
    const addr = await host.start();
    cleanups.push(() => host.stop());

    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const info = new HostDeviceInfoAdapter({ baseUrl, hostToken: host.hostToken });

    expect(await info.getFreeBytes()).toBeGreaterThan(0);
    const cpu = await info.getCpuUsage();
    expect(cpu).toBeGreaterThanOrEqual(0);
    expect(cpu).toBeLessThanOrEqual(100);
    const mem = await info.getMemoryUsage();
    expect(mem).toBeGreaterThan(0);
    expect(mem).toBeLessThanOrEqual(100);
    expect(await info.getTemperatureC!()).toBe(56.3);
    expect(await info.getSystemUptimeSeconds!()).toBeGreaterThanOrEqual(0);

    // Screenshot nyata via POST /__screenshot
    const shot = await info.captureScreenshot!();
    expect(shot).toMatch(/^data:image\/jpeg;base64,/);

    // NF-07: apps/web/src/main.ts tidak boleh lagi menggambar kanvas palsu "Digital Signage Screen Snapshot"
    const mainSrc = readFileSync(WEB_MAIN_TS, 'utf8');
    expect(mainSrc).not.toContain('Digital Signage Screen Snapshot');
  });

  it('events/queue.jsonl menerapkan FIFO maks 1000, idempotensi, tahan kill -9, dan mengirim nilai nyata ke CMS tanpa duplikat', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-n17-q-'));
    const thermalDir = mkdtempSync(join(tmpdir(), 'signage-n17-q-therm-'));
    const serverDir = mkdtempSync(join(tmpdir(), 'signage-n17-srv-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(thermalDir, { recursive: true, force: true }));
    cleanups.push(() => rmSync(serverDir, { recursive: true, force: true }));

    mkdirSync(join(thermalDir, 'thermal_zone0'), { recursive: true });
    writeFileSync(join(thermalDir, 'thermal_zone0', 'temp'), '61800\n');

    // 1. Uji langsung batas FIFO 1000 & deduplikasi ID pada HostEventQueue
    const qUnit = new HostEventQueue(stateDir, 1000);
    for (let i = 0; i < 1005; i++) {
      qUnit.enqueue({ id: `ev-${i}`, payload: { kind: 'net_change', detail: { i } }, ts: 1000 + i });
    }
    // Duplikat id tidak menambah baris
    qUnit.enqueue({ id: 'ev-1004', payload: { kind: 'net_change', detail: { dup: true } }, ts: 9999 });
    expect(qUnit.size()).toBe(1000);
    const items = qUnit.list();
    expect(items[0].id).toBe('ev-5'); // 5 tertua dibuang FIFO
    expect(items[999].id).toBe('ev-1004');
    // Bersihkan untuk uji integrasi end-to-end berikutnya
    qUnit.ack(items.map((x) => x.id));
    expect(qUnit.size()).toBe(0);

    // 2. Uji integrasi nyata Host -> TelemetryManager -> restart (kill -9) -> signage-server -> CMS GET /api/v1/screens/:id
    const srvConfig = loadConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      STORAGE_DIR: serverDir,
      COOKIE_SECRET: 'n1-7-telemetry-cookie-secret-minimum-32-chars'
    });
    const srvApp = buildApp(srvConfig);
    const srvUrl = await srvApp.listen({ port: 0, host: '127.0.0.1' });
    cleanups.push(async () => {
      (srvApp as any).realtimeService.close();
      srvApp.server.closeAllConnections?.();
      await srvApp.close();
    });

    // Jalankan host1, daftarkan & pasangkan perangkat ke screen-lobby-01
    const distDir = makeTempDist();
    const host1 = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      webDistDir: distDir,
      thermalDir
    });
    const addr1 = await host1.start();
    const base1 = `http://127.0.0.1:${addr1.port}`;
    const keyStore1 = new HostKeyStoreAdapter({ baseUrl: base1, hostToken: host1.hostToken });
    const storage1 = new HostStorageAdapter({ baseUrl: base1, hostToken: host1.hostToken });
    const info1 = new HostDeviceInfoAdapter({ baseUrl: base1, hostToken: host1.hostToken });
    const pubJwk = await keyStore1.getPublicKeyJwk();

    const regRes = await srvApp.inject({
      method: 'POST',
      url: '/api/v1/player/register',
      payload: {
        node_name: 'Node-N17',
        pin_verifier: { alg: 'pbkdf2-sha256', iter: 600000, salt: 's', hash: 'h' },
        public_key: pubJwk,
        platform: 'linux-arm64',
        mode: 'host',
        version: '1.0.0-host',
        capabilities: info1.getCapabilities()
      }
    });
    const { device_id: deviceId, pairing_code: code, poll_token: pollToken } = regRes.json();

    const loginRes = await srvApp.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'admin', password: 'Admin123456!' }
    });
    const cookie = loginRes.cookies.find((c: any) => c.name === '__Host-session')!.value;
    const csrf = loginRes.json().csrf_token as string;
    const cmsHeaders = { cookie: `__Host-session=${cookie}`, 'x-csrf-token': csrf };

    await srvApp.inject({
      method: 'POST',
      url: '/api/v1/screens/screen-lobby-01/pair',
      headers: cmsHeaders,
      payload: { code }
    });
    const pollRes = await srvApp.inject({
      method: 'GET',
      url: `/api/v1/player/pairing/${deviceId}`,
      headers: { authorization: `Poll ${pollToken}` }
    });
    const deviceToken = pollRes.json().device_token as string;

    // Saat offline, catat 2 event nyata -> tersimpan di events/queue.jsonl (0600)
    const offlineConn = { isConnected: () => false, getMode: () => 'polling', sendWsMessage: () => {} } as any;
    const clock1 = new ClockManager();
    const signer1 = new SignerManager(keyStore1, clock1, deviceId, deviceToken, storage1);
    const noopNet = {
      fetch: async () => {
        throw new Error('offline');
      },
      createWebSocket: () => ({})
    } as any;
    const telem1 = new TelemetryManager(noopNet, storage1, offlineConn, signer1, info1, srvUrl);
    await telem1.init();
    await telem1.recordEvent('render_error', { item_id: 'i-crash-1' });
    await telem1.recordEvent('disk_low', { free_mb: 120 });
    telem1.stop();

    const queuePath = join(stateDir, 'events', 'queue.jsonl');
    expect(existsSync(queuePath)).toBe(true);
    expect(statSync(queuePath).mode & 0o777).toBe(0o600);

    // Simulasikan kill -9: matikan host1 dan tambahkan 1 baris terpotong korup di akhir queue.jsonl
    await host1.stop();
    appendFileSync(queuePath, '{"id":"truncated-after-kill9","payload":');

    // Boot ulang host2 + koneksi pulih ke signage-server nyata
    const host2 = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      webDistDir: distDir,
      thermalDir
    });
    const addr2 = await host2.start();
    cleanups.push(() => host2.stop());
    const base2 = `http://127.0.0.1:${addr2.port}`;
    const keyStore2 = new HostKeyStoreAdapter({ baseUrl: base2, hostToken: host2.hostToken });
    const storage2 = new HostStorageAdapter({ baseUrl: base2, hostToken: host2.hostToken });
    const info2 = new HostDeviceInfoAdapter({ baseUrl: base2, hostToken: host2.hostToken });

    const realNet = {
      fetch: async (url: string, init?: RequestInit) => {
        const res = await fetch(url, init);
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        return {
          status: res.status,
          headers,
          json: () => res.json(),
          text: () => res.text(),
          arrayBuffer: () => res.arrayBuffer()
        };
      },
      createWebSocket: () => ({})
    };

    const clock2 = new ClockManager();
    const signer2 = new SignerManager(keyStore2, clock2, deviceId, deviceToken, storage2);
    const telem2 = new TelemetryManager(realNet as any, storage2, offlineConn, signer2, info2, srvUrl);
    await telem2.init();
    telem2.incrementErrorCount(2);
    await telem2.sendHeartbeat();
    // Panggil kedua kali untuk verifikasi tidak mengirim ulang event yang sudah di-ack (tanpa duplikat)
    await telem2.sendHeartbeat();
    telem2.stop();

    // Antrean di host kini kosong
    expect(await storage2.listQueuedEvents!()).toHaveLength(0);

    // Event terkirim tepat 2 (tanpa duplikat) di server
    const serverEvents = await (srvApp as any).db.listEvents(deviceId);
    expect(serverEvents).toHaveLength(2);
    expect(serverEvents.map((e: any) => e.kind).sort()).toEqual(['disk_low', 'render_error']);

    // CMS GET /api/v1/screens/screen-lobby-01 menampilkan nilai nyata (disk, suhu 61.8 °C, error_count=2)
    const cmsScreen = (
      await srvApp.inject({ method: 'GET', url: '/api/v1/screens/screen-lobby-01', headers: cmsHeaders })
    ).json();
    expect(cmsScreen.diagnostics.free_bytes).toBeGreaterThan(0);
    expect(cmsScreen.diagnostics.temp_c).toBe(61.8);
    expect(cmsScreen.diagnostics.error_count).toBe(2);
    expect(cmsScreen.diagnostics.health_status).toBe('degraded');
  }, 20_000);
});
