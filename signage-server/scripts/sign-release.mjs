#!/usr/bin/env node
/**
 * SK2-1 / SV-18: Alat penandatanganan rilis LURING (offline) Ed25519 untuk signage-node.
 * Kunci privat rilis tidak pernah disimpan atau dipasang pada server produksi;
 * server produksi cukup mengonfigurasi RELEASE_SIGNING_PUBLIC_KEY.
 *
 * Pemakaian:
 *   node scripts/sign-release.mjs --keygen --out-dir ./offline-keys
 *   node scripts/sign-release.mjs --key ./release-private.pem --artifact ./pkg.tar.gz \
 *     --platform linux-arm64 --channel stable --version 2.1.0 [--min-version 1.5.0] [--notes "..."] [--out bundle.json]
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalizeJson(v)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(',')}}`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

if (args.keygen) {
  const outDir = resolve(String(args['out-dir'] || '.'));
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const privPath = join(outDir, 'release-private.pem');
  const pubPath = join(outDir, 'release-public.pem');
  writeFileSync(privPath, privateKey, { mode: 0o600 });
  chmodSync(privPath, 0o600);
  writeFileSync(pubPath, publicKey, { mode: 0o644 });
  const keyId = createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
  process.stdout.write(
    `${JSON.stringify({ ok: true, key_id: keyId, private_key_path: privPath, public_key_path: pubPath }, null, 2)}\n`
  );
  process.exit(0);
}

const keyPath = args.key;
const artifactPath = args.artifact;
const platform = String(args.platform || '').trim();
const channel = String(args.channel || 'stable').trim().toLowerCase();
const version = String(args.version || '').trim();
const minVersion = args['min-version'] ? String(args['min-version']).trim() : undefined;
const notes = String(args.notes || '').trim();
const pubDate = args['pub-date'] ? String(args['pub-date']).trim() : new Date().toISOString();
const rollback = Boolean(args.rollback);

if (!keyPath || !artifactPath || !platform || !version) {
  process.stderr.write(
    'Pemakaian: sign-release.mjs --key <priv.pem> --artifact <file> --platform <p> --version <v> [--channel stable|canary] [--min-version <mv>] [--notes <n>]\n'
  );
  process.exit(1);
}

const privPem = readFileSync(resolve(String(keyPath)), 'utf8');
const artifactBuf = readFileSync(resolve(String(artifactPath)));
const filename = basename(String(artifactPath));
const sha256 = createHash('sha256').update(artifactBuf).digest('hex');
const url = `/updates/binaries/${filename}`;

const unsignedPayload = {
  platform,
  channel,
  version,
  pub_date: pubDate,
  notes,
  url,
  sha256,
  size: artifactBuf.length,
  filename,
  ...(minVersion ? { min_version: minVersion } : {}),
  ...(rollback ? { rollback: true } : {})
};

const canonical = canonicalizeJson(unsignedPayload);
const sigBuf = cryptoSign(null, Buffer.from(canonical, 'utf8'), createPrivateKey(privPem));
const signature = sigBuf.toString('base64url');

const bundle = {
  platform,
  channel,
  version,
  pub_date: pubDate,
  notes,
  filename,
  sha256,
  size: artifactBuf.length,
  artifact_base64: artifactBuf.toString('base64'),
  signature,
  ...(minVersion ? { min_version: minVersion } : {}),
  ...(rollback ? { rollback: true, force_rollback: true } : {})
};

const jsonOut = `${JSON.stringify(bundle, null, 2)}\n`;
if (args.out) {
  writeFileSync(resolve(String(args.out)), jsonOut, { mode: 0o600 });
} else {
  process.stdout.write(jsonOut);
}
