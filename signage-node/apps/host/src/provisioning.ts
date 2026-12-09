import { existsSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_BOOT_CONFIG_PATHS = [
  '/boot/firmware/signage-node.json',
  '/boot/signage-node.json'
];
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const PLACEHOLDER_FINGERPRINTS = new Set([
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'
]);

export type ProvisioningSource = 'boot_file' | 'state_file' | 'env' | 'mdns' | 'none';

export interface HostProvisioningConfig {
  server_urls: string[];
  ca_fingerprint: string;
  enrollment_token?: string;
  node_name_prefix: string;
  suggested_node_name: string;
  source: ProvisioningSource;
  mdns_urls: string[];
}

export interface LoadProvisioningOptions {
  stateDir: string;
  bootConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  allowInsecure?: boolean;
  mdnsDiscoverer?: () => Promise<string[]>;
  deviceSuffix?: string;
}

export function normalizeProvisioningFingerprint(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/^sha256:/i, '')
    .replace(/[:\s-]/g, '')
    .toLowerCase();
  if (!SHA256_HEX_REGEX.test(cleaned) || PLACEHOLDER_FINGERPRINTS.has(cleaned)) {
    return '';
  }
  return cleaned;
}

export function normalizeProvisioningUrl(raw: unknown, allowInsecure = false): string | null {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowInsecure && proto === 'http:')) {
    return null;
  }
  if (parsed.username || parsed.password || !parsed.hostname || parsed.search || parsed.hash) {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function sanitizeNodeNamePrefix(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || 'Signage';
}

/**
 * Mem-parsing keluaran `avahi-browse -ptr _signage._tcp`.
 * Baris resolved berformat:
 * `=;<iface>;<proto>;<name>;<type>;<domain>;<hostname>;<address>;<port>;<txt>`
 */
export function parseAvahiBrowseOutput(stdout: string, allowInsecure = false): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('=')) continue;
    const parts = line.split(';');
    if (parts.length < 9) continue;
    const serviceType = parts[4];
    if (serviceType !== '_signage._tcp') continue;

    const host = (parts[6] || parts[7] || '').trim().replace(/\.$/, '');
    const portNum = Number.parseInt((parts[8] || '').trim(), 10);
    if (!host || !Number.isFinite(portNum) || portNum <= 0 || portNum > 65535) continue;

    const scheme = 'https';
    const hostFormatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    const rawUrl = portNum === 443 ? `${scheme}://${hostFormatted}` : `${scheme}://${hostFormatted}:${portNum}`;
    const normalized = normalizeProvisioningUrl(rawUrl, allowInsecure);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      urls.push(normalized);
    }
  }

  return urls;
}

export async function discoverMdnsServers(
  options: { timeoutMs?: number; allowInsecure?: boolean } = {}
): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('avahi-browse', ['-ptr', '_signage._tcp'], {
      timeout: options.timeoutMs ?? 2000,
      maxBuffer: 256 * 1024
    });
    return parseAvahiBrowseOutput(stdout, options.allowInsecure);
  } catch {
    return [];
  }
}

interface RawProvisioningFile {
  server_urls?: unknown;
  server_url?: unknown;
  ca_fingerprint?: unknown;
  enrollment_token?: unknown;
  node_name_prefix?: unknown;
}

function readJsonFileIfExists(path: string): RawProvisioningFile | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RawProvisioningFile;
    }
  } catch {
    // abaikan berkas konfigurasi korup dan lanjutkan ke sumber berikutnya
  }
  return null;
}

function buildSuggestedNodeName(prefix: string, deviceSuffix?: string): string {
  const rawSuffix =
    deviceSuffix ||
    hostname()
      .replace(/[^A-Za-z0-9]+/g, '')
      .slice(-6)
      .toUpperCase() ||
    'NODE01';
  const suffix = rawSuffix.replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 12) || 'NODE01';
  return `${prefix}-${suffix}`;
}

/**
 * N1-8: Membaca konfigurasi provisioning dari:
 * 1. `/boot/firmware/signage-node.json` (atau `bootConfigPath` / `SIGNAGE_BOOT_CONFIG`)
 * 2. `<stateDir>/signage-node.json` (partisi data)
 * 3. Environment (`SERVER_URLS` / `SERVER_URL`, `CA_FINGERPRINT`, `ENROLLMENT_TOKEN`, `NODE_NAME_PREFIX`)
 * Lalu menggabungkannya dengan penemuan mDNS `_signage._tcp` (deduplikasi, menjaga prioritas).
 */
export async function loadProvisioningConfig(
  options: LoadProvisioningOptions
): Promise<HostProvisioningConfig> {
  const env = options.env ?? process.env;
  const secureEnvRaw = String(env.SECURE_CONNECTION ?? '0').trim().toLowerCase();
  const requireSecure = secureEnvRaw === '1' || secureEnvRaw === 'true';
  const allowInsecure =
    options.allowInsecure ??
    (!requireSecure || (env.NODE_ENV !== 'production' && env.SIGNAGE_ALLOW_INSECURE === '1'));

  let rawData: RawProvisioningFile | null = null;
  let source: ProvisioningSource = 'none';

  const bootCandidates = options.bootConfigPath
    ? [options.bootConfigPath]
    : env.SIGNAGE_BOOT_CONFIG
      ? [env.SIGNAGE_BOOT_CONFIG, ...DEFAULT_BOOT_CONFIG_PATHS]
      : DEFAULT_BOOT_CONFIG_PATHS;

  for (const candidate of bootCandidates) {
    const parsed = readJsonFileIfExists(candidate);
    if (parsed) {
      rawData = parsed;
      source = 'boot_file';
      break;
    }
  }

  if (!rawData) {
    const stateFile = join(options.stateDir, 'signage-node.json');
    const parsed = readJsonFileIfExists(stateFile);
    if (parsed) {
      rawData = parsed;
      source = 'state_file';
    }
  }

  if (!rawData) {
    const envUrlsRaw = env.SERVER_URLS || env.SERVER_URL || '';
    const envUrls = envUrlsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (envUrls.length > 0 || env.CA_FINGERPRINT || env.ENROLLMENT_TOKEN || env.NODE_NAME_PREFIX) {
      rawData = {
        server_urls: envUrls,
        ca_fingerprint: env.CA_FINGERPRINT,
        enrollment_token: env.ENROLLMENT_TOKEN,
        node_name_prefix: env.NODE_NAME_PREFIX
      };
      source = 'env';
    }
  }

  const rawUrls: unknown[] = [];
  if (Array.isArray(rawData?.server_urls)) {
    rawUrls.push(...rawData.server_urls);
  }
  if (typeof rawData?.server_url === 'string' && rawData.server_url.trim()) {
    rawUrls.push(rawData.server_url);
  }

  const mdnsRaw = options.mdnsDiscoverer
    ? await options.mdnsDiscoverer().catch(() => [])
    : await discoverMdnsServers({ allowInsecure });

  const mdnsUrls: string[] = [];
  const seenMdns = new Set<string>();
  for (const u of mdnsRaw) {
    const norm = normalizeProvisioningUrl(u, allowInsecure);
    if (norm && !seenMdns.has(norm)) {
      seenMdns.add(norm);
      mdnsUrls.push(norm);
    }
  }

  const serverUrls: string[] = [];
  const seenUrls = new Set<string>();
  for (const u of rawUrls) {
    const norm = normalizeProvisioningUrl(u, allowInsecure);
    if (norm && !seenUrls.has(norm)) {
      seenUrls.add(norm);
      serverUrls.push(norm);
    }
  }
  for (const u of mdnsUrls) {
    if (!seenUrls.has(u)) {
      seenUrls.add(u);
      serverUrls.push(u);
    }
  }

  if (source === 'none' && mdnsUrls.length > 0) {
    source = 'mdns';
  }

  const caFingerprint = normalizeProvisioningFingerprint(
    rawData?.ca_fingerprint ?? env.CA_FINGERPRINT ?? ''
  );
  const enrollmentTokenRaw = String(rawData?.enrollment_token ?? env.ENROLLMENT_TOKEN ?? '').trim();
  const nodeNamePrefix = sanitizeNodeNamePrefix(
    rawData?.node_name_prefix ?? env.NODE_NAME_PREFIX ?? 'Signage'
  );

  return {
    server_urls: serverUrls,
    ca_fingerprint: caFingerprint,
    ...(enrollmentTokenRaw ? { enrollment_token: enrollmentTokenRaw } : {}),
    node_name_prefix: nodeNamePrefix,
    suggested_node_name: buildSuggestedNodeName(nodeNamePrefix, options.deviceSuffix),
    source,
    mdns_urls: mdnsUrls
  };
}
