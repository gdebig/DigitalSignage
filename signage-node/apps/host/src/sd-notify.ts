import { execFile } from 'node:child_process';

export interface SdNotifyOptions {
  env?: NodeJS.ProcessEnv;
  sender?: (state: string, socketPath: string) => Promise<boolean>;
}

function defaultSystemdNotify(state: string, _socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const args: string[] = [];
    if (state === 'READY=1') {
      args.push('--ready');
    } else if (state === 'WATCHDOG=1') {
      args.push('WATCHDOG=1');
    } else {
      args.push(state);
    }
    execFile('systemd-notify', args, { timeout: 2000 }, (err) => {
      resolve(!err);
    });
  });
}

/**
 * Mengirim notifikasi systemd (`READY=1`, `WATCHDOG=1`, `STOPPING=1`) bila `NOTIFY_SOCKET` diset.
 * Aman (no-op mengembalikan `false`) ketika tidak berjalan di bawah `Type=notify` systemd.
 */
export async function sendSdNotify(state: string, options: SdNotifyOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  const socketPath = (env.NOTIFY_SOCKET || '').trim();
  if (!socketPath) {
    return false;
  }
  const sender = options.sender ?? defaultSystemdNotify;
  try {
    return await sender(state, socketPath);
  } catch {
    return false;
  }
}
