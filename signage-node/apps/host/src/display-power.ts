import { execFile, spawn } from 'node:child_process';
import type { DisplayPowerActual } from '@signage/protocol';

export type CecExecFn = (
  bin: string,
  args: string[],
  stdin?: string
) => Promise<{ stdout: string; stderr: string }>;

export interface LinuxCecOptions {
  execFn?: CecExecFn;
  timeoutMs?: number;
}

function defaultExec(bin: string, args: string[], stdin?: string, timeoutMs = 4000): Promise<{ stdout: string; stderr: string }> {
  if (stdin === undefined) {
    return new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 128 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`${bin} timeout after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${bin} exited with code ${code}: ${stderr.trim()}`));
      }
    });

    child.stdin.write(stdin);
    child.stdin.end();
  });
}

export function parseCecPowerStatus(output: string): DisplayPowerActual {
  const lower = String(output || '').toLowerCase();
  if (/power status:\s*on\b|pwr-state:\s*on\b|\(0x00\)/.test(lower)) {
    return 'on';
  }
  if (/power status:\s*standby\b|pwr-state:\s*standby\b|\(0x01\)/.test(lower)) {
    return 'standby';
  }
  if (/absent|not connected|no cec|no devices|unable to open|failed to open|nack/i.test(lower)) {
    return 'absent';
  }
  return 'unknown';
}

/**
 * N2-3 / AN-24:
 * Adaptor daya layar Linux HDMI-CEC memakai `cec-ctl` sebagai prioritas utama,
 * dengan fallback otomatis ke `cec-client` bila `cec-ctl` tidak tersedia.
 */
export class LinuxCecDisplayPowerAdapter {
  private readonly execFn: CecExecFn;

  constructor(options: LinuxCecOptions = {}) {
    const timeoutMs = options.timeoutMs ?? 4000;
    this.execFn = options.execFn ?? ((bin, args, stdin) => defaultExec(bin, args, stdin, timeoutMs));
  }

  async setPower(state: 'on' | 'standby'): Promise<void> {
    const cecCtlArgs = state === 'on' ? ['--to', '0', '--image-view-on'] : ['--to', '0', '--standby'];
    try {
      await this.execFn('cec-ctl', cecCtlArgs);
      return;
    } catch {
      // fallback ke cec-client
    }

    const stdinCmd = state === 'on' ? 'on 0\n' : 'standby 0\n';
    await this.execFn('cec-client', ['-s', '-d', '1'], stdinCmd);
  }

  async getActualState(): Promise<DisplayPowerActual> {
    try {
      const res = await this.execFn('cec-ctl', ['--to', '0', '--give-device-power-status']);
      return parseCecPowerStatus(`${res.stdout}\n${res.stderr}`);
    } catch {
      // fallback ke cec-client
    }

    try {
      const res = await this.execFn('cec-client', ['-s', '-d', '1'], 'pow 0\n');
      return parseCecPowerStatus(`${res.stdout}\n${res.stderr}`);
    } catch {
      return 'absent';
    }
  }
}
