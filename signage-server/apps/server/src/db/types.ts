import type {
  Capabilities,
  DisplayPowerStatus,
  Manifest,
  NodeState,
  PinVerifier,
  Policy,
  ScreenOrientation,
  SigningKeyInfo
} from '@signage/protocol';

export type UserRole = 'admin' | 'contributor' | 'user';

export interface User {
  id: string;
  username: string;
  password_hash: string;
  role: UserRole;
  name?: string;
  email?: string;
  allowed_groups?: string[];
  totp_secret?: string | null;
  totp_enabled: boolean;
  totp_last_used_step?: number | null;
  totp_recovery_hashes?: string[];
  must_change_password?: boolean;
  created_at: number;
}

export interface Session {
  id: string;
  user_id: string;
  csrf_token: string;
  expires_at: number;
  created_at?: number;
  last_activity_at?: number;
  idle_timeout_ms?: number;
}

export interface ScreenGroup {
  id: string;
  name: string;
  description?: string;
  playlist_id?: string | null;
  created_at: number;
}

export interface PlaylistItemSchedule {
  rrule?: string;
  start?: string;
  end?: string;
}

export interface PlaylistItem {
  id: string;
  media_id: string;
  duration: number; // in seconds
  priority?: number;
  schedule?: PlaylistItemSchedule | null;
  valid_from?: string | null;
  valid_to?: string | null;
}

export interface Playlist {
  id: string;
  name: string;
  description?: string;
  items: PlaylistItem[];
  created_at: number;
  updated_at: number;
}

export type ScreenHealthStatus =
  | 'healthy'
  | 'degraded'
  | 'identity_unknown'
  | 'revoked'
  | 'offline';

export type ScreenIdentityStatus = 'ok' | 'identity_unknown' | 'revoked' | 'unpaired';

export interface ScreenDiagnostics {
  health_status?: ScreenHealthStatus;
  identity_status?: ScreenIdentityStatus;
  degraded_reason?: string | null;
  free_bytes?: number | null;
  temp_c?: number | null;
  cpu?: number | null;
  mem?: number | null;
  error_count?: number;
  uptime_s?: number | null;
  now_playing?: string | null;
  failed_assets?: string[];
  app_version?: string | null;
  manifest_version?: string | null;
  has_screenshot?: boolean;
  last_screenshot_at?: number | null;
  display?: DisplayPowerStatus | null;
  updated_at?: number | null;
}

export interface Screen {
  id: string;
  name: string;
  group_id?: string | null;
  group_key?: string | null;
  playlist_id?: string | null;
  orientation: ScreenOrientation;
  timezone: string;
  critical: boolean;
  device_id?: string | null;
  status: NodeState;
  last_heartbeat_at?: number | null;
  capabilities?: Capabilities | null;
  pin_verifier?: PinVerifier | null;
  policy?: Policy | null;
  root_item_id?: string | null;
  last_screenshot?: string | null;
  last_screenshot_path?: string | null;
  last_screenshot_at?: number | null;
  diagnostics?: ScreenDiagnostics | null;
  manifest_serial?: number;
  created_at: number;
}

export interface Device {
  id: string;
  public_key: JsonWebKey;
  token_hash?: string | null;
  token_issued_at?: number;
  previous_token_hash?: string | null;
  previous_token_expires_at?: number | null;
  raw_token?: string | null;
  revoked_at?: number | null;
  platform: string;
  mode: string;
  version: string;
  capabilities: Capabilities;
  created_at: number;
}

export interface Pairing {
  id: string;
  code: string;
  qr_token: string;
  poll_token: string;
  device_id: string;
  expires_at: number;
  used: boolean;
  device_token?: string | null;
}

export interface MediaItem {
  id: string;
  name: string;
  type: string;
  mime: string;
  size: number;
  sha256: string;
  path: string;
  thumbnail_path?: string | null;
  uploaded_by?: string | null;
  meta: Record<string, any>;
  created_at: number;
}

export interface NonceRecord {
  device_id: string;
  nonce: string;
  expires_at: number;
}

export interface EventRecord {
  id: string;
  device_id: string;
  kind: string;
  detail: Record<string, any>;
  ts: number;
}

export interface ProofOfPlayRecord {
  id: string;
  screen_id: string;
  item_id: string;
  started_at: number;
  duration_s: number;
}

export interface AuditRecord {
  id: string;
  user_id: string;
  action: string;
  target_type: string;
  target_id: string;
  details: Record<string, any>;
  ts: number;
  prev_hash?: string;
  entry_hash?: string;
}

export interface PendingCommand {
  id: string;
  screen_id: string;
  device_id: string;
  payload: any;
  created_at: number;
  expires_at?: number;
  delivered_at?: number | null;
}

export interface SigningKeyRecord {
  kid: string;
  enc_private?: string;
  public_pem: string;
  jwk: JsonWebKey;
  status: 'active' | 'retired' | 'revoked';
  created_at: number;
}
