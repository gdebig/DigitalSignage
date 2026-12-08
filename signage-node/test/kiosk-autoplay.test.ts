import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attemptVideoAutoplay } from '../apps/web/src/autoplay.js';

const KIOSK_SCRIPT = fileURLToPath(new URL('../deploy/linux/signage-kiosk.sh', import.meta.url));

async function waitForFileLineCount(filePath: string, expectedLines: number, timeoutMs = 10_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const lines = readFileSync(filePath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      if (lines.length >= expectedLines) {
        return lines;
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${expectedLines} lines in ${filePath}`);
}

describe('N0-7 — Autoplay Fallback & Chromium Kiosk Relaunch', () => {
  const dirsToClean: string[] = [];
  const procs: ChildProcess[] = [];

  afterEach(() => {
    while (procs.length > 0) {
      const p = procs.pop()!;
      if (p.exitCode === null && !p.killed) {
        try {
          p.kill('SIGKILL');
        } catch {}
      }
    }
    while (dirsToClean.length > 0) {
      rmSync(dirsToClean.pop()!, { recursive: true, force: true });
    }
  });

  describe('attemptVideoAutoplay() (apps/web/src/autoplay.ts)', () => {
    it('plays video with audio automatically when unmuted autoplay is allowed and hides badge', async () => {
      let playCalls = 0;
      const video = {
        volume: 0,
        muted: true,
        play: async () => {
          playCalls += 1;
        }
      };
      const badge = { style: { display: 'flex' } };

      const result = await attemptVideoAutoplay(video, badge, false);
      expect(result).toBe('playing_with_audio');
      expect(playCalls).toBe(1);
      expect(video.muted).toBe(false);
      expect(video.volume).toBe(0.8);
      expect(badge.style.display).toBe('none');
    });

    it('falls back to muted playback and displays unmute badge when NotAllowedError occurs', async () => {
      let playCalls = 0;
      const video = {
        volume: 0,
        muted: false,
        play: async () => {
          playCalls += 1;
          if (playCalls === 1) {
            const err = new Error('Autoplay blocked by browser policy');
            err.name = 'NotAllowedError';
            throw err;
          }
        }
      };
      const badge = { style: { display: 'none' } };

      const result = await attemptVideoAutoplay(video, badge, false);
      expect(result).toBe('playing_muted_fallback');
      expect(playCalls).toBe(2);
      expect(video.muted).toBe(true);
      expect(badge.style.display).toBe('flex');
    });

    it('does not force mute or show badge on transient AbortError', async () => {
      const video = {
        volume: 0,
        muted: false,
        play: async () => {
          const err = new Error('The play() request was interrupted');
          err.name = 'AbortError';
          throw err;
        }
      };
      const badge = { style: { display: 'none' } };

      const result = await attemptVideoAutoplay(video, badge, false);
      expect(result).toBe('aborted');
      expect(video.muted).toBe(false);
      expect(badge.style.display).toBe('none');
    });
  });

  it('cleans Singleton* and crashed Preferences on every loop iteration, relaunches <= 10s after kill -9, and exits cleanly on SIGTERM', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'signage-n0-7-kiosk-'));
    dirsToClean.push(tmpDir);

    const profileDir = join(tmpDir, 'chromium-profile');
    const defaultDir = join(profileDir, 'Default');
    const cacheDir = join(tmpDir, 'cache');
    mkdirSync(defaultDir, { recursive: true });

    const launchLog = join(tmpDir, 'launches.log');
    const pidFile = join(tmpDir, 'browser.pid');
    const fakeBrowser = join(tmpDir, 'fake-chromium.sh');

    writeFileSync(
      fakeBrowser,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${launchLog}"
printf '%s\\n' "$$" > "${pidFile}"
sleep 60 &
SLEEP_PID=$!
trap 'kill "$SLEEP_PID" 2>/dev/null || true; exit 0' SIGTERM SIGINT
wait "$SLEEP_PID"
`,
      'utf8'
    );
    chmodSync(fakeBrowser, 0o755);

    // Seed crash remnants: SingletonLock + pretty-printed crashed Preferences
    writeFileSync(join(profileDir, 'SingletonLock'), 'stale-lock');
    writeFileSync(join(profileDir, 'SingletonCookie'), 'stale-cookie');
    const prefsPath = join(defaultDir, 'Preferences');
    writeFileSync(
      prefsPath,
      JSON.stringify({ profile: { exited_cleanly: false, exit_type: 'Crashed' } }, null, 2),
      'utf8'
    );

    // Local player HTTP server on 127.0.0.1:0
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Player OK</body></html>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const kioskProc = spawn('bash', [KIOSK_SCRIPT], {
        env: {
          ...process.env,
          SIGNAGE_PLAYER_URL: `http://127.0.0.1:${port}/`,
          SIGNAGE_STATE_DIR: tmpDir,
          SIGNAGE_PROFILE_DIR: profileDir,
          SIGNAGE_CACHE_DIR: cacheDir,
          SIGNAGE_BROWSER_BIN: fakeBrowser
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      procs.push(kioskProc);

      // 1. Wait for launch #1
      const lines1 = await waitForFileLineCount(launchLog, 1, 8000);
      const launch1Args = lines1[0];
      expect(launch1Args).toContain('--kiosk');
      expect(launch1Args).toContain('--noerrdialogs');
      expect(launch1Args).toContain('--disable-infobars');
      expect(launch1Args).toContain('--no-first-run');
      expect(launch1Args).toContain('--disable-session-crashed-bubble');
      expect(launch1Args).toContain('--autoplay-policy=no-user-gesture-required');
      expect(launch1Args).toContain('--check-for-update-interval=31536000');
      expect(launch1Args).toContain('--password-store=basic');
      expect(launch1Args).toContain(`--user-data-dir=${profileDir}`);

      // Verify crash remnants were cleaned before launch #1
      expect(existsSync(join(profileDir, 'SingletonLock'))).toBe(false);
      expect(existsSync(join(profileDir, 'SingletonCookie'))).toBe(false);
      const prefsAfter1 = JSON.parse(readFileSync(prefsPath, 'utf8'));
      expect(prefsAfter1.profile.exited_cleanly).toBe(true);
      expect(prefsAfter1.profile.exit_type).toBe('Normal');

      // 2. Re-inject crash remnants and send SIGKILL (kill -9) to browser process
      writeFileSync(join(profileDir, 'SingletonSocket'), 'stale-socket-2');
      writeFileSync(
        prefsPath,
        '{"profile":{"exited_cleanly": false, "exit_type": "Crashed"}}',
        'utf8'
      );
      const browserPid1 = Number(readFileSync(pidFile, 'utf8').trim());
      expect(browserPid1).toBeGreaterThan(0);

      const killedAt = Date.now();
      process.kill(browserPid1, 'SIGKILL');

      // 3. Relaunch #2 MUST occur within <= 10 seconds with profile cleaned again
      const lines2 = await waitForFileLineCount(launchLog, 2, 10_000);
      const relaunchElapsedMs = Date.now() - killedAt;
      expect(lines2.length).toBeGreaterThanOrEqual(2);
      expect(relaunchElapsedMs).toBeLessThanOrEqual(10_000);
      expect(existsSync(join(profileDir, 'SingletonSocket'))).toBe(false);
      const prefsAfter2 = JSON.parse(readFileSync(prefsPath, 'utf8'));
      expect(prefsAfter2.profile.exited_cleanly).toBe(true);
      expect(prefsAfter2.profile.exit_type).toBe('Normal');

      // 4. Send SIGTERM to signage-kiosk.sh -> clean exit 0
      const exitCode = await new Promise<number | null>((resolve) => {
        kioskProc.once('exit', (code) => resolve(code));
        kioskProc.kill('SIGTERM');
      });
      expect(exitCode).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});
