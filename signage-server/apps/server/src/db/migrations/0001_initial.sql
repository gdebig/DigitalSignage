-- Digital Signage PostgreSQL 16 Migration 0001 (S1-2)
-- Diselaraskan penuh dengan apps/server/src/db/types.ts dan SECURITY.md SV-15 (tanpa token plaintext).

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(64) PRIMARY KEY,
  applied_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  username VARCHAR(64) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role VARCHAR(32) NOT NULL,
  name TEXT,
  email TEXT,
  allowed_groups JSONB,
  totp_secret TEXT,
  totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  csrf_token VARCHAR(128) NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS screen_groups (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  description TEXT,
  playlist_id VARCHAR(64),
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS playlists (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  description TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS screens (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  group_id VARCHAR(64),
  group_key VARCHAR(64),
  playlist_id VARCHAR(64),
  orientation VARCHAR(16) NOT NULL DEFAULT 'landscape',
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Jakarta',
  critical BOOLEAN NOT NULL DEFAULT FALSE,
  device_id VARCHAR(64),
  status VARCHAR(32) NOT NULL DEFAULT 'offline',
  last_heartbeat_at BIGINT,
  capabilities JSONB,
  pin_verifier JSONB,
  policy JSONB,
  root_item_id VARCHAR(64),
  last_screenshot_path TEXT,
  last_screenshot_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id VARCHAR(64) PRIMARY KEY,
  public_key JSONB NOT NULL,
  token_hash VARCHAR(128),
  revoked_at BIGINT,
  platform VARCHAR(64) NOT NULL,
  mode VARCHAR(32) NOT NULL,
  version VARCHAR(32) NOT NULL,
  capabilities JSONB NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS pairings (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(16) UNIQUE NOT NULL,
  qr_token VARCHAR(128) UNIQUE NOT NULL,
  poll_token VARCHAR(128) UNIQUE NOT NULL,
  device_id VARCHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS media (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL,
  mime VARCHAR(128) NOT NULL,
  size BIGINT NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  path TEXT NOT NULL,
  thumbnail_path TEXT,
  uploaded_by VARCHAR(64),
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS nonces (
  device_id VARCHAR(64) NOT NULL,
  nonce VARCHAR(128) NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (device_id, nonce)
);

CREATE TABLE IF NOT EXISTS events (
  id VARCHAR(64) PRIMARY KEY,
  device_id VARCHAR(64) NOT NULL,
  kind VARCHAR(64) NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  ts BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS proof_of_play (
  id VARCHAR(64) PRIMARY KEY,
  screen_id VARCHAR(64) NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  started_at BIGINT NOT NULL,
  duration_s INT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  target_type VARCHAR(64) NOT NULL,
  target_id VARCHAR(64) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  ts BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS signing_keys (
  kid VARCHAR(64) PRIMARY KEY,
  enc_private TEXT,
  public_pem TEXT NOT NULL,
  jwk JSONB NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_commands (
  id VARCHAR(64) PRIMARY KEY,
  screen_id VARCHAR(64) NOT NULL,
  device_id VARCHAR(64) NOT NULL,
  payload JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  delivered_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_nonces_exp ON nonces (expires_at);
CREATE INDEX IF NOT EXISTS idx_screens_device ON screens (device_id);
CREATE INDEX IF NOT EXISTS idx_media_sha256 ON media (sha256);
CREATE INDEX IF NOT EXISTS idx_events_device_ts ON events (device_id, ts);
CREATE INDEX IF NOT EXISTS idx_pop_screen_started ON proof_of_play (screen_id, started_at);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log (ts);
CREATE INDEX IF NOT EXISTS idx_pending_cmd_device ON pending_commands (device_id) WHERE delivered_at IS NULL;
