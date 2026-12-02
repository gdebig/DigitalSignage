import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildApp } from '../../signage-server/apps/server/src/app.js';
import { loadConfig } from '../../signage-server/apps/server/src/config/index.js';

/**
 * Baseline Security Verification Suite — signage-node
 * (SEC-T30..T44 akan ditambahkan bertahap pada tugas SN0-1..SN1-10 sesuai IMPLEMENTATION_PLAN.md)
 */
describe('Signage Node Security Baseline & Protocol Contract Parity', () => {
  it('keeps PROTOCOL_CONTRACT.md and SECURITY_PROTOCOL.md byte-identical with signage-server', () => {
    const nodeContract = readFileSync(resolve(process.cwd(), 'docs/PROTOCOL_CONTRACT.md'), 'utf-8');
    const serverContract = readFileSync(resolve(process.cwd(), '../signage-server/docs/PROTOCOL_CONTRACT.md'), 'utf-8');
    expect(nodeContract).toBe(serverContract);

    const nodeSecProto = readFileSync(resolve(process.cwd(), 'docs/SECURITY_PROTOCOL.md'), 'utf-8');
    const serverSecProto = readFileSync(resolve(process.cwd(), '../signage-server/docs/SECURITY_PROTOCOL.md'), 'utf-8');
    expect(nodeSecProto).toBe(serverSecProto);
  });

  it('verifies server pairing endpoint enforces SK0-1 default-deny (401 without Admin session)', async () => {
    const config = loadConfig({
      PORT: '0',
      NODE_ENV: 'test',
      STORAGE_DIR: '/tmp/signage-node-sec-baseline',
      COOKIE_SECRET: 'node-sec-baseline-secret-at-least-32-chars'
    });
    const app = buildApp(config);
    await app.ready();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/screens/screen-lobby-01/pair',
        payload: { code: 'ABCDEF' }
      });
      expect(res.statusCode).toBe(401);
    } finally {
      (app as any).realtimeService.close();
      await app.close();
    }
  });
});
