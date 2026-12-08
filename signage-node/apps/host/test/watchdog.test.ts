import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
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
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHostServer } from '../src/server.js';
import { startHostAliveHeartbeat } from '../../web/src/adapters/host.js';

const SERVICE_PATH = resolve(import.meta.dirname, '../../../deploy/linux/signage-node.service');
const KIOSK_SCRIPT = resolve(import.meta.dirname, '../../../deploy/linux/signage-kiosk.sh');

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timeout (${timeoutMs} ms) menunggu: ${label}`);
}

describe('N1-6 — Watchdog (/__alive, WATCHDOG=1, WatchdogSec=60), unclean_shutdown & Pemulihan Bertingkat Kiosk', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeTempDist() {
    const distDir = mkdtempSync(join(tmpdir(), 'signage-n16-dist-'));
    cleanups.push(() => rmSync(distDir, { recursive: true, force: true }));
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body>OK</body></html>');
    return distDir;
  }

  it('POST /__alive & HostWatchdog mengirim WATCHDOG=1 hanya saat denyut <= 60 dtk dan berhenti saat renderer membeku', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-n16-wd-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const webDistDir = makeTempDist();

    let fakeNowMs = 1_765_000_000_000;
    const notifiedStates: string[] = [];

    const host = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      webDistDir,
      nowProvider: () => fakeNowMs,
      watchdogMaxSilenceMs: 60_000,
      sdNotifySender: async (state) => {
        notifiedStates.push(state);
        return true;
      },
      sdNotifyEnv: { NOTIFY_SOCKET: '/run/systemd/notify' }
    });
    const addr = await host.start();
    cleanups.push(() => host.stop());

    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Kirim denyut lewat startHostAliveHeartbeat() dari host adapter
    const stopBeat = startHostAliveHeartbeat({
      baseUrl,
      hostToken: host.hostToken,
      intervalMs: 50
    });
    cleanups.push(() => stopBeat());

    await waitFor(
      () => host.watchdog.getAliveCount() >= 1,
      2000,
      'minimal 1 POST /__alive diterima host'
    );
    stopBeat();

    // Pada t + 30 dtk (<= 60 dtk): watchdog mengirim WATCHDOG=1
    fakeNowMs += 30_000;
    expect(await host.watchdog.tick()).toBe(true);
    expect(notifiedStates).toContain('WATCHDOG=1');

    // Simulasi Chromium dibekukan (SIGSTOP) selama 65 dtk (> 60 dtk):
    // watchdog WAJIB berhenti mengirim WATCHDOG=1 sehingga systemd me-restart layanan!
    const countBeforeFreeze = notifiedStates.length;
    fakeNowMs += 35_000; // total 65 dtk sejak denyut terakhir
    expect(await host.watchdog.tick()).toBe(false);
    expect(notifiedStates.length).toBe(countBeforeFreeze);

    const healthFrozen = await (await fetch(`${baseUrl}/__health`)).json();
    expect(healthFrozen.renderer_alive).toBe(false);

    // Begitu halaman mengirim POST /__alive lagi -> pulih dan WATCHDOG=1 kembali terkirim
    const resAlive = await fetch(`${baseUrl}/__alive`, {
      method: 'POST',
      headers: { 'X-Signage-Host': host.hostToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'playing' })
    });
    expect(resAlive.status).toBe(200);
    expect(await host.watchdog.tick()).toBe(true);
    expect(notifiedStates.length).toBe(countBeforeFreeze + 1);
  });

  it('run/running.lock mendeteksi unclean_shutdown dan memverifikasi integritas aset media di latar (menghapus yang korup)', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-n16-lock-'));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const webDistDir = makeTempDist();
    const lockPath = join(stateDir, 'run', 'running.lock');

    // 1. Start bersih pertama kali -> lock terbuat (0600), unclean_shutdown === false
    const host1 = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr1 = await host1.start();
    expect(existsSync(lockPath)).toBe(true);
    expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    expect(host1.watchdog.wasUncleanShutdown()).toBe(false);

    // Simpan 2 aset media sah di host1
    const goodData = Buffer.from('good-media-asset-payload');
    const goodSha = createHash('sha256').update(goodData).digest('hex');
    const badData = Buffer.from('will-be-corrupted-after-power-loss');
    const badSha = createHash('sha256').update(badData).digest('hex');

    const base1 = `http://127.0.0.1:${addr1.port}`;
    for (const [sha, buf] of [
      [goodSha, goodData],
      [badSha, badData]
    ] as const) {
      const p = await fetch(`${base1}/__media/${sha}.part?offset=0`, {
        method: 'PUT',
        headers: { 'X-Signage-Host': host1.hostToken },
        body: buf
      });
      expect(p.status).toBe(200);
      const c = await fetch(`${base1}/__media/${sha}/commit`, {
        method: 'POST',
        headers: { 'X-Signage-Host': host1.hostToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: buf.length, sha256: sha })
      });
      expect(c.status).toBe(200);
    }

    // Shutdown bersih -> running.lock dihapus
    await host1.stop();
    expect(existsSync(lockPath)).toBe(false);

    // 2. Simulasikan mati listrik: running.lock tertinggal + badSha dirusak di disk
    mkdirSync(join(stateDir, 'run'), { recursive: true, mode: 0o700 });
    writeFileSync(lockPath, JSON.stringify({ pid: 99999, started_at: Date.now() - 60_000 }), {
      mode: 0o600
    });
    writeFileSync(join(stateDir, 'media', badSha), Buffer.from('CORRUPTED-DISK-BLOCKS'));

    // Start host2 -> mendeteksi unclean_shutdown === true & membersihkan aset korup di latar
    const host2 = createHostServer({ host: '127.0.0.1', port: 0, stateDir, webDistDir });
    const addr2 = await host2.start();
    cleanups.push(() => host2.stop());

    expect(host2.watchdog.wasUncleanShutdown()).toBe(true);
    const health2 = await (await fetch(`http://127.0.0.1:${addr2.port}/__health`)).json();
    expect(health2.unclean_shutdown).toBe(true);

    // Tunggu verifikasi integritas latar selesai
    await waitFor(
      () => host2.watchdog.getIntegrityCheckStatus().completed,
      5000,
      'verifikasi integritas aset latar selesai'
    );
    const report = host2.watchdog.getIntegrityCheckStatus();
    expect(report.checked).toBe(2);
    expect(report.corruptedRemoved).toEqual([badSha]);
    expect(host2.mediaStore.hasCommitted(badSha)).toBe(false);
    expect(host2.mediaStore.hasCommitted(goodSha)).toBe(true);
  });

  it('deploy/linux/signage-node.service mengaktifkan WatchdogSec=60 dan lolos systemd-analyze verify', () => {
    const unit = readFileSync(SERVICE_PATH, 'utf8');
    expect(unit).toMatch(/^Type=notify$/m);
    expect(unit).toMatch(/^NotifyAccess=main$/m);
    expect(unit).toMatch(/^WatchdogSec=60$/m);

    const res = spawnSync('systemd-analyze', ['verify', SERVICE_PATH], { encoding: 'utf8' });
    const fatal = `${res.stdout || ''}\n${res.stderr || ''}`
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .filter(
        (l) =>
          !l.includes('No such file or directory') &&
          !l.includes('not found') &&
          !l.includes('Invalid user/group') &&
          !l.includes('is not executable')
      );
    expect(fatal).toEqual([]);
  });

  it('signage-kiosk.sh memicu restart signage-node pada 3x gagal, reboot 1x pada 5x gagal, dan menahan loop reboot pada 5x berikutnya (<10 mnt)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'signage-n16-kiosk-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const binDir = join(tmpDir, 'bin');
    const profileDir = join(tmpDir, 'profile');
    const cacheDir = join(tmpDir, 'cache');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });

    const sudoLog = join(tmpDir, 'sudo.log');
    const crashCountFile = join(tmpDir, 'crashes.count');

    // Stub sudo yang mencatat perintah systemctl (restart / reboot)
    const fakeSudo = join(binDir, 'sudo');
    writeFileSync(
      fakeSudo,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${sudoLog}"
exit 0
`,
      'utf8'
    );
    chmodSync(fakeSudo, 0o755);

    // Fake Chromium yang langsung crash (exit 1) 11 kali, lalu diam sampai SIGTERM
    const fakeBrowser = join(tmpDir, 'fake-browser.sh');
    writeFileSync(
      fakeBrowser,
      `#!/usr/bin/env bash
c=0
if [[ -f "${crashCountFile}" ]]; then c="$(cat "${crashCountFile}")"; fi
c=$((c + 1))
printf '%s' "$c" > "${crashCountFile}"
if [[ "$c" -le 11 ]]; then
  exit 1
fi
sleep 30 &
SP=$!
trap 'kill "$SP" 2>/dev/null || true; exit 0' SIGTERM SIGINT
wait "$SP"
`,
      'utf8'
    );
    chmodSync(fakeBrowser, 0o755);

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    const proc: ChildProcess = spawn('bash', [KIOSK_SCRIPT], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
        SIGNAGE_PLAYER_URL: `http://127.0.0.1:${port}/`,
        SIGNAGE_STATE_DIR: tmpDir,
        SIGNAGE_PROFILE_DIR: profileDir,
        SIGNAGE_CACHE_DIR: cacheDir,
        SIGNAGE_BROWSER_BIN: fakeBrowser,
        SIGNAGE_RELAUNCH_SLEEP: '0.05'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cleanups.push(() => {
      if (proc.exitCode === null && !proc.killed) proc.kill('SIGKILL');
    });

    await waitFor(
      () => existsSync(crashCountFile) && Number(readFileSync(crashCountFile, 'utf8').trim()) >= 11,
      10_000,
      '11 siklus crash peramban selesai'
    );

    const exitCode = await new Promise<number | null>((resolveExit) => {
      proc.once('exit', (code) => resolveExit(code));
      proc.kill('SIGTERM');
    });
    expect(exitCode).toBe(0);

    const actions = readFileSync(sudoLog, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const restarts = actions.filter((l) => l.includes('systemctl restart signage-node'));
    const reboots = actions.filter((l) => l.includes('systemctl reboot'));

    // Pada 11 crash: 2x mencapai hitungan ke-3 (siklus 3 & siklus 8) -> restart signage-node
    expect(restarts.length).toBeGreaterThanOrEqual(1);
    // Pada 11 crash: 2x mencapai hitungan ke-5 (siklus 5 & siklus 10), tetapi REBOOT_GUARD_SECONDS=600 membatasi tepat 1 reboot!
    expect(reboots.length).toBe(1);
  }, 15_000);
});
