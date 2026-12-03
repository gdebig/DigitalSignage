import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  authErrorBodySchema,
  healthzResponseSchema,
  type AuthErrorCode
} from '@signage/protocol';
import { createServerSim, parseServerSimArgs } from '../src/index.js';

const SIM_DIST_ENTRY = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealthz(url: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`server-sim at ${url} did not respond on /healthz`);
}

describe('N0-1 — server-sim --fault Modes & Auth Error Contract Fixtures', () => {
  const procs: ChildProcess[] = [];

  afterEach(() => {
    while (procs.length > 0) {
      const p = procs.pop()!;
      if (p.exitCode === null && !p.killed) {
        p.kill('SIGKILL');
      }
    }
  });

  it('parses --fault and --port CLI arguments accurately and rejects invalid fault names', () => {
    expect(parseServerSimArgs(['--fault', 'clock_skew', '--port', '4123'])).toMatchObject({
      fault: 'clock_skew',
      port: 4123,
      host: '127.0.0.1'
    });
    expect(parseServerSimArgs(['--fault=device_not_found'])).toMatchObject({
      fault: 'device_not_found',
      port: 4000
    });
    expect(parseServerSimArgs(['--fault', 'device_revoked'])).toMatchObject({
      fault: 'device_revoked'
    });
    expect(parseServerSimArgs(['--fault', 'nonce_reused'])).toMatchObject({
      fault: 'nonce_reused'
    });
    expect(() => parseServerSimArgs(['--fault', 'nonexistent_fault'])).toThrow(/fault/i);
  });

  const faultCases: Array<{
    fault: 'clock_skew' | 'device_not_found' | 'device_revoked' | 'nonce_reused' | 'device_not_paired';
    expectedStatus: number;
    expectedCode: AuthErrorCode;
  }> = [
    { fault: 'clock_skew', expectedStatus: 401, expectedCode: 'clock_skew' },
    { fault: 'device_not_found', expectedStatus: 401, expectedCode: 'device_not_found' },
    { fault: 'device_revoked', expectedStatus: 401, expectedCode: 'device_revoked' },
    { fault: 'nonce_reused', expectedStatus: 409, expectedCode: 'nonce_reused' },
    { fault: 'device_not_paired', expectedStatus: 404, expectedCode: 'device_not_paired' }
  ];

  for (const tc of faultCases) {
    it(`triggers --fault ${tc.fault} with HTTP ${tc.expectedStatus} and contract-valid AuthErrorBody`, async () => {
      const sim = createServerSim({ fault: tc.fault });
      await sim.app.ready();
      try {
        const res = await sim.app.inject({
          method: 'GET',
          url: '/api/v1/player/manifest',
          headers: {
            authorization: 'Device sim_dev_token_valid',
            'x-device-id': 'dev-sim-1234',
            'x-ts': String(Math.floor(Date.now() / 1000)),
            'x-nonce': 'nonce-sim-1',
            'x-sig': 'dummy-sig'
          }
        });

        expect(res.statusCode).toBe(tc.expectedStatus);
        expect(Number.isFinite(Number(res.headers['x-server-time']))).toBe(true);
        const body = res.json();
        expect(authErrorBodySchema.safeParse(body).success).toBe(true);
        expect(body.code).toBe(tc.expectedCode);
        expect(typeof body.error).toBe('string');
        expect(body.error.length).toBeGreaterThan(0);
        expect(typeof body.server_time).toBe('number');
      } finally {
        await sim.app.close();
      }
    });
  }

  it('allows recovering from --fault clock_skew after bootstrapping clock from GET /healthz', async () => {
    const sim = createServerSim({ fault: 'clock_skew', clockOffsetMs: 3600 * 1000 });
    await sim.app.ready();
    try {
      // Unadjusted client clock -> 401 clock_skew
      const resSkew = await sim.app.inject({
        method: 'GET',
        url: '/api/v1/player/manifest',
        headers: {
          authorization: 'Device sim_dev_token_valid',
          'x-device-id': 'dev-sim-1234',
          'x-ts': String(Math.floor(Date.now() / 1000)),
          'x-nonce': 'nonce-skew-1',
          'x-sig': 'dummy-sig'
        }
      });
      expect(resSkew.statusCode).toBe(401);
      expect(resSkew.json().code).toBe('clock_skew');

      // Bootstrap clock from /healthz
      const healthRes = await sim.app.inject({ method: 'GET', url: '/healthz' });
      expect(healthRes.statusCode).toBe(200);
      const healthBody = healthRes.json();
      expect(healthzResponseSchema.safeParse(healthBody).success).toBe(true);
      const serverTimeMs = Number(healthRes.headers['x-server-time']);
      expect(serverTimeMs).toBe(healthBody.timestamp);

      // Retry with corrected X-Ts -> 200 OK
      const resOk = await sim.app.inject({
        method: 'GET',
        url: '/api/v1/player/manifest',
        headers: {
          authorization: 'Device sim_dev_token_valid',
          'x-device-id': 'dev-sim-1234',
          'x-ts': String(Math.floor(serverTimeMs / 1000)),
          'x-nonce': 'nonce-skew-2',
          'x-sig': 'dummy-sig'
        }
      });
      expect(resOk.statusCode).toBe(200);
      expect(resOk.json().version).toBeDefined();
    } finally {
      await sim.app.close();
    }
  });

  it('runs as a CLI process with --fault device_revoked --port <port> on loopback 127.0.0.1', async () => {
    const port = await getFreePort();
    const proc = spawn(process.execPath, [SIM_DIST_ENTRY, '--fault', 'device_revoked', '--port', String(port)], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    procs.push(proc);

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealthz(baseUrl);

    const res = await fetch(`${baseUrl}/api/v1/player/manifest`, {
      headers: {
        authorization: 'Device sim_dev_token_valid',
        'x-device-id': 'dev-sim-1234',
        'x-ts': String(Math.floor(Date.now() / 1000)),
        'x-nonce': 'nonce-cli-1',
        'x-sig': 'dummy-sig'
      }
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(authErrorBodySchema.safeParse(body).success).toBe(true);
    expect(body.code).toBe('device_revoked');

    proc.kill('SIGTERM');
    await new Promise<void>((resolve) => proc.once('exit', () => resolve()));
  }, 15_000);
});
