import { describe, it, expect } from 'vitest';
import {
  canonicalizeJson,
  formatRestStringToSign,
  signP1363,
  verifyP1363,
  signManifestObject,
  verifyManifestObject,
  signCommandObject,
  verifyCommandObject,
  hashSha256Hex
} from '../src/index.js';
import {
  manifestSchema,
  helloPayloadSchema,
  heartbeatPayloadSchema,
  statusPayloadSchema,
  commandPayloadSchema
} from '../src/schemas.js';
import {
  TEST_KEYS,
  SAMPLE_CAPABILITIES,
  SAMPLE_MANIFEST_UNIX
} from '../fixtures/vectors.js';

describe('Contract & Protocol Suite', () => {
  describe('RFC 8785 Canonical JSON', () => {
    it('sorts keys lexicographically regardless of definition order', () => {
      const obj1 = { z: 1, a: 2, m: { y: 'last', b: 'first' } };
      const obj2 = { a: 2, m: { b: 'first', y: 'last' }, z: 1 };
      expect(canonicalizeJson(obj1)).toBe('{"a":2,"m":{"b":"first","y":"last"},"z":1}');
      expect(canonicalizeJson(obj1)).toBe(canonicalizeJson(obj2));
    });

    it('formats -0 as 0 per RFC 8785', () => {
      expect(canonicalizeJson({ zero: -0 })).toBe('{"zero":0}');
    });
  });

  describe('REST Request Signature (IEEE P1363)', () => {
    it('signs and verifies REST request string correctly', () => {
      const method = 'GET';
      const path = '/api/v1/player/manifest';
      const ts = 1774351200;
      const nonce = 'random-nonce-1234';
      const body = '';

      const stringToSign = formatRestStringToSign(method, path, ts, nonce, body);
      expect(stringToSign).toBe(
        `GET\n/api/v1/player/manifest\n1774351200\nrandom-nonce-1234\n${hashSha256Hex('')}`
      );

      const sigB64Url = signP1363(TEST_KEYS.node.privateKeyPem, stringToSign);
      expect(sigB64Url).toBeDefined();

      const valid = verifyP1363(TEST_KEYS.node.publicKeyPem, stringToSign, sigB64Url);
      expect(valid).toBe(true);

      // Mutated body or ts fails
      const mutatedString = formatRestStringToSign(method, path, ts + 1, nonce, body);
      expect(verifyP1363(TEST_KEYS.node.publicKeyPem, mutatedString, sigB64Url)).toBe(false);
    });
  });

  describe('Manifest ES256 Signing & Verification', () => {
    it('signs manifest and verifies schema and signature', () => {
      const signedManifest = signManifestObject(
        TEST_KEYS.server.privateKeyPem,
        SAMPLE_MANIFEST_UNIX,
        TEST_KEYS.server.kid
      );

      // Verify schema
      const parseResult = manifestSchema.safeParse(signedManifest);
      expect(parseResult.success).toBe(true);

      // Verify cryptographic signature
      const valid = verifyManifestObject(TEST_KEYS.server.publicKeyPem, signedManifest);
      expect(valid).toBe(true);

      // Tampered manifest rejected
      const tampered = { ...signedManifest, root: 'tampered-root' };
      expect(verifyManifestObject(TEST_KEYS.server.publicKeyPem, tampered)).toBe(false);
    });
  });

  describe('Server Commands (cmd.*)', () => {
    it('signs and verifies cmd.reload with ES256', () => {
      const cmd = {
        cmd: 'cmd.reload' as const,
        params: { reason: 'manual_refresh' }
      };

      const signedCmd = signCommandObject(TEST_KEYS.server.privateKeyPem, cmd, TEST_KEYS.server.kid);
      expect(commandPayloadSchema.safeParse(signedCmd).success).toBe(true);

      expect(verifyCommandObject(TEST_KEYS.server.publicKeyPem, signedCmd)).toBe(true);

      // Tampered params rejected
      const tampered = { ...signedCmd, params: { reason: 'malicious' } };
      expect(verifyCommandObject(TEST_KEYS.server.publicKeyPem, tampered)).toBe(false);
    });
  });

  describe('WebSocket Schemas', () => {
    it('validates hello payload', () => {
      const hello = {
        device_id: 'node-dev-001',
        ts: Date.now(),
        nonce: 'nonce-abc',
        sig: 'p1363-sig',
        player_version: '1.0.0',
        platform: 'linux-x86_64',
        mode: 'desktop',
        capabilities: SAMPLE_CAPABILITIES
      };
      expect(helloPayloadSchema.safeParse(hello).success).toBe(true);
    });

    it('validates heartbeat and status payloads', () => {
      const status = {
        state: 'playing',
        now_playing: 'item-01',
        free_bytes: 5000000000,
        failed_assets: []
      };
      expect(statusPayloadSchema.safeParse(status).success).toBe(true);

      const heartbeat = {
        state: 'playing',
        manifest_version: 'v1.0',
        app_version: '1.0.0',
        now_playing: 'item-01',
        free_bytes: 5000000000,
        cpu: 15.5,
        mem: 32.0,
        error_count: 0,
        mode: 'desktop',
        uptime_s: 3600
      };
      expect(heartbeatPayloadSchema.safeParse(heartbeat).success).toBe(true);
    });
  });
});
