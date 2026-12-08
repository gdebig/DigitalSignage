import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CommandHandler,
  DisplayPowerController,
  evaluatePowerPolicy,
  type DisplayPowerAdapter
} from '../../../packages/player-core/src/index.js';
import { LinuxCecDisplayPowerAdapter } from '../src/display-power.js';
import { createHostServer, type HostServerInstance } from '../src/server.js';

describe('N2-3 — Daya Layar CEC (cec-ctl/cec-client, cmd.power, policy.power & Display Hilang != Crash)', () => {
  const tempDirs: string[] = [];
  const hosts: HostServerInstance[] = [];

  afterEach(async () => {
    for (const h of hosts.splice(0)) {
      await h.stop();
    }
    for (const d of tempDirs.splice(0)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('LinuxCecDisplayPowerAdapter drives cec-ctl, falls back to cec-client, parses status, and exposes ND-10 /__display/* routes', async () => {
    const calls: Array<{ bin: string; args: string[]; stdin?: string }> = [];

    // 1. Jalur utama: cec-ctl tersedia
    const cecCtlAdapter = new LinuxCecDisplayPowerAdapter({
      execFn: async (bin, args, stdin) => {
        calls.push({ bin, args, stdin });
        if (args.includes('--give-device-power-status')) {
          return { stdout: 'pwr-state: on (0x00)\n', stderr: '' };
        }
        return { stdout: 'ok\n', stderr: '' };
      }
    });

    await cecCtlAdapter.setPower('on');
    await cecCtlAdapter.setPower('standby');
    const st1 = await cecCtlAdapter.getActualState();
    expect(st1).toBe('on');
    expect(calls[0].bin).toBe('cec-ctl');
    expect(calls[0].args).toContain('--image-view-on');
    expect(calls[1].bin).toBe('cec-ctl');
    expect(calls[1].args).toContain('--standby');

    // 2. Fallback: cec-ctl ENOENT -> jatuh otomatis ke cec-client
    const fallbackCalls: Array<{ bin: string; args: string[]; stdin?: string }> = [];
    const fallbackAdapter = new LinuxCecDisplayPowerAdapter({
      execFn: async (bin, args, stdin) => {
        fallbackCalls.push({ bin, args, stdin });
        if (bin === 'cec-ctl') {
          const err: any = new Error('spawn cec-ctl ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
        if (stdin?.includes('pow 0')) {
          return { stdout: 'power status: standby\n', stderr: '' };
        }
        return { stdout: 'ok\n', stderr: '' };
      }
    });
    await fallbackAdapter.setPower('standby');
    expect(await fallbackAdapter.getActualState()).toBe('standby');
    expect(fallbackCalls.some((c) => c.bin === 'cec-client' && c.stdin?.includes('standby 0'))).toBe(true);

    // 3. Ekspos lewat host ND-10 POST /__display/power & GET /__display/status
    const stateDir = mkdtempSync(join(tmpdir(), 'signage-n2-3-'));
    tempDirs.push(stateDir);
    const host = createHostServer({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      displayPowerAdapter: cecCtlAdapter
    });
    hosts.push(host);
    const { port } = await host.start();
    const base = `http://127.0.0.1:${port}`;

    // Tanpa X-Signage-Host -> 403
    expect((await fetch(`${base}/__display/status`)).status).toBe(403);

    const setRes = await fetch(`${base}/__display/power`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signage-Host': host.hostToken
      },
      body: JSON.stringify({ state: 'standby' })
    });
    expect(setRes.status).toBe(200);
    expect((await setRes.json()).desired).toBe('standby');

    const getRes = await fetch(`${base}/__display/status`, {
      headers: { 'X-Signage-Host': host.hostToken }
    });
    expect(getRes.status).toBe(200);
    const stJson = await getRes.json();
    expect(stJson.display.desired).toBe('standby');
    expect(stJson.display.actual).toBe('on');
  });

  it('evaluates policy.power windows in screen timezone, executes signed cmd.power, and enforces display-absent != crash (wait <=60s, max 1 reboot)', async () => {
    const policy = {
      tz: 'Asia/Jakarta',
      windows: [{ days: ['MO', 'TU', 'WE', 'TH', 'FR'] as any, on: '07:30', off: '21:00' }]
    };

    // Senin 09:00 WIB (02:00 UTC) -> on
    expect(evaluatePowerPolicy(policy, Date.parse('2026-06-08T02:00:00Z'))).toBe('on');
    // Senin 22:00 WIB (15:00 UTC) -> standby
    expect(evaluatePowerPolicy(policy, Date.parse('2026-06-08T15:00:00Z'))).toBe('standby');
    // Minggu 09:00 WIB -> standby (di luar hari kerja)
    expect(evaluatePowerPolicy(policy, Date.parse('2026-06-07T02:00:00Z'))).toBe('standby');

    // Jendela lintas tengah malam (22:00 - 06:00 UTC)
    const overnight = { tz: 'UTC', windows: [{ on: '22:00', off: '06:00' }] };
    expect(evaluatePowerPolicy(overnight, Date.parse('2026-06-08T23:30:00Z'))).toBe('on');
    expect(evaluatePowerPolicy(overnight, Date.parse('2026-06-09T03:00:00Z'))).toBe('on');
    expect(evaluatePowerPolicy(overnight, Date.parse('2026-06-09T12:00:00Z'))).toBe('standby');

    // CommandHandler mengeksekusi cmd.power
    const powerCmds: Array<'on' | 'standby'> = [];
    const cmdHandler = new CommandHandler({ recordEvent: async () => {} } as any, {
      onPower: async (state) => {
        powerCmds.push(state);
      }
    });
    await cmdHandler.executeCommand({ cmd: 'cmd.power', state: 'standby' });
    await cmdHandler.executeCommand({ cmd: 'cmd.power', params: { state: 'on' } });
    expect(powerCmds).toEqual(['standby', 'on']);

    // DisplayPowerController: "display hilang != crash" (tunggu <= 60 dtk, maks 1 reboot)
    let fakeNowMs = 1_765_000_000_000;
    let actualState: 'on' | 'standby' | 'absent' | 'unknown' = 'absent';
    let rebootCount = 0;
    const setHistory: Array<'on' | 'standby'> = [];

    const mockAdapter: DisplayPowerAdapter = {
      setPower: async (state) => {
        setHistory.push(state);
      },
      getActualState: async () => actualState
    };

    const controller = new DisplayPowerController(mockAdapter, {
      nowProvider: () => fakeNowMs,
      absentGraceMs: 60_000,
      onRecoveryReboot: async () => {
        rebootCount += 1;
      }
    });

    // t=0: display hilang -> mulai tunggu, belum reboot
    const r0 = await controller.pollDisplayHealth();
    expect(r0.actual).toBe('absent');
    expect(r0.rebootTriggered).toBe(false);
    expect(rebootCount).toBe(0);

    // t=45s: masih <= 60 dtk -> tetap tunggu tanpa reboot
    fakeNowMs += 45_000;
    const r45 = await controller.pollDisplayHealth();
    expect(r45.rebootTriggered).toBe(false);
    expect(rebootCount).toBe(0);

    // t=61s (> 60 dtk): picu tepat 1× recovery reboot
    fakeNowMs += 16_000;
    const r61 = await controller.pollDisplayHealth();
    expect(r61.rebootTriggered).toBe(true);
    expect(rebootCount).toBe(1);

    // t=180s (masih hilang): TIDAK BOLEH reboot lagi (maks 1 reboot!)
    fakeNowMs += 120_000;
    const r180 = await controller.pollDisplayHealth();
    expect(r180.rebootTriggered).toBe(false);
    expect(rebootCount).toBe(1);

    // Terapkan jadwal daya
    await controller.applyPolicy(policy, Date.parse('2026-06-08T15:00:00Z'));
    expect(setHistory).toEqual(['standby']);
    expect(controller.getDesiredState()).toBe('standby');
  });
});
