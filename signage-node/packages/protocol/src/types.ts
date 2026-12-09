export type ScreenOrientation = 'landscape' | 'portrait';

export type NodeState = 'playing' | 'locked' | 'offline' | 'emergency' | 'frozen';

export type CommandKind =
  | 'cmd.reload'
  | 'cmd.restart'
  | 'cmd.screenshot'
  | 'cmd.freeze'
  | 'cmd.logs'
  | 'cmd.check'
  | 'cmd.rename'
  | 'cmd.reset'
  | 'cmd.migrate'
  | 'cmd.power'
  | 'cmd.token.rotate';

export type EventKind =
  | 'fullscreen_exit'
  | 'pin_fail'
  | 'asset_fail'
  | 'crash'
  | 'net_change'
  | 'manifest_reject'
  | 'entry_skipped'
  | 'clock_skew'
  | 'update_fail'
  // Protocol v1.1 additions (§4)
  | 'identity_unknown'
  | 'identity_revoked'
  | 'asset_corrupt'
  | 'disk_low'
  | 'watchdog_restart'
  | 'update_rollback'
  | 'render_error';

/**
 * Kode galat autentikasi mesin-terbaca (PROTOCOL_CONTRACT.md v1.1 §3).
 */
export type AuthErrorCode =
  | 'bad_request_auth'
  | 'clock_skew'
  | 'device_not_found'
  | 'device_revoked'
  | 'invalid_token'
  | 'bad_signature'
  | 'nonce_reused'
  | 'device_not_paired';

/**
 * Badan respons galat autentikasi 401/404/409 dari rute perangkat (PROTOCOL_CONTRACT.md v1.1 §3).
 */
export interface AuthErrorBody {
  error: string;
  code: AuthErrorCode;
  server_time: number;
}

/**
 * Respons endpoint tanpa autentikasi `GET /healthz` (PROTOCOL_CONTRACT.md §11 & SECURITY.md SV-17).
 */
export interface HealthzResponse {
  status: 'pass' | 'fail';
  timestamp: number;
  database: 'connected' | 'down';
  uptime_s?: number;
  sig_ver?: number[];
}

export interface Capabilities {
  codecs: string[];
  max_resolution: [number, number];
  audio_out: 'hdmi' | 'analog' | 'none';
  hls: boolean;
  webrtc: boolean;
  service_worker: boolean;
  wake_lock: boolean;
  mediacaps: Record<string, string>;
}

export interface WsEnvelope<T = any> {
  v: number;
  t: string;
  id: string;
  ts: number;
  seq?: number;
  p: T;
}

export interface HelloPayload {
  device_id: string;
  ts: number;
  nonce: string;
  sig: string;
  player_version: string;
  platform: string;
  mode: string;
  capabilities: Capabilities;
}

export interface WelcomePayload {
  server_time: number;
  heartbeat_s: number;
  manifest_version: string;
  session_id?: string;
  sig_ver?: number;
}

export type DisplayPowerDesired = 'on' | 'standby' | 'unknown';
export type DisplayPowerActual = 'on' | 'standby' | 'absent' | 'unknown';

export interface DisplayPowerStatus {
  desired: DisplayPowerDesired;
  actual: DisplayPowerActual;
}

export interface StatusPayload {
  state: NodeState;
  now_playing: string | null;
  free_bytes: number;
  failed_assets: string[];
  display?: DisplayPowerStatus;
}

export interface HeartbeatPayload {
  state: NodeState;
  manifest_version: string;
  app_version: string;
  now_playing: string | null;
  free_bytes: number;
  cpu: number;
  mem: number;
  error_count: number;
  mode: string;
  uptime_s: number;
  display?: DisplayPowerStatus;
}

export interface AckPayload {
  server_time?: number;
  manifest_version?: string;
  cmd_pending?: boolean;
}

export interface ManifestChangedPayload {
  version: string;
}

export interface CommandPayload {
  cmd: CommandKind;
  params?: Record<string, any>;
  sig: {
    kid: string;
    alg: 'ES256';
    value: string;
  };
}

export interface EventPayload {
  kind: EventKind;
  detail: Record<string, any>;
}

export interface ByePayload {
  reason: 'revoked' | 'frozen' | 'upgrade';
}

export interface PinVerifier {
  alg: 'pbkdf2-sha256';
  iter: number;
  salt: string;
  hash: string;
}

export interface PowerWindow {
  days?: Array<'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU'>;
  on: string; // HH:MM
  off: string; // HH:MM
}

export interface PowerPolicy {
  windows: PowerWindow[];
  tz: string;
}

export interface Policy {
  domain_allowlist: string[];
  heartbeat_s: number;
  download_parallel: number;
  download_window: { start: string; end: string } | null;
  volume: number;
  free_space_min: string;
  power?: PowerPolicy;
  screenshots?: boolean;
}

export interface SigningKeyInfo {
  kid: string;
  jwk: JsonWebKey;
}

export interface ManifestAsset {
  url: string;
  size: number;
  sha256: string;
  mime: string;
}

export interface ManifestItemSchedule {
  rrule?: string;
  start?: string;
  end?: string;
}

export interface ManifestItem {
  id: string;
  type:
    | 'image'
    | 'video'
    | 'animation'
    | 'web'
    | 'youtube'
    | 'hls'
    | 'widget'
    | 'doc'
    | 'playlist';
  duration?: number; // seconds (for images/widgets)
  asset_id?: string;
  url?: string; // for web/youtube/hls
  priority: number;
  schedule?: ManifestItemSchedule;
  valid_from?: string;
  valid_to?: string;
  target?: Record<string, any>;
  children?: string[]; // child item IDs
  meta?: Record<string, any>;
}

export interface Manifest {
  version: string;
  screen_id?: string;
  serial?: number;
  issued_at?: number;
  rollback_to?: number;
  screen: {
    name: string;
    orientation: ScreenOrientation;
    timezone: string;
  };
  root: string;
  items: Record<string, ManifestItem>;
  assets: Record<string, ManifestAsset>;
  pin_verifier: PinVerifier;
  policy: Policy;
  keys: SigningKeyInfo[];
  sig: {
    kid: string;
    alg: 'ES256';
    value: string;
  };
}

export interface UpdatesResponse {
  version: string;
  notes: string;
  pub_date: string;
  url: string;
  signature: string;
}

export interface PairingRegisterRequest {
  node_name: string;
  pin_verifier: PinVerifier;
  public_key: JsonWebKey;
  platform: string;
  mode: string;
  version: string;
  capabilities: Capabilities;
  enrollment_token?: string;
}

export interface PairingRegisterResponse {
  device_id: string;
  pairing_code: string;
  qr_token: string;
  poll_token: string;
  expires_in: number;
  key_fingerprint?: string;
}

export interface PairingStatusResponse {
  status: 'pending' | 'paired' | 'expired';
  device_token?: string;
  server_signing_keys?: SigningKeyInfo[];
}
