-- Digital Signage PostgreSQL 16 Initial Schema

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  username VARCHAR(64) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role VARCHAR(32) NOT NULL,
  totp_secret TEXT,
  totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) REFERENCES users(id) ON DELETE CASCADE,
  csrf_token VARCHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS screens (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  group_key VARCHAR(64),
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
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id VARCHAR(64) PRIMARY KEY,
  public_key JSONB NOT NULL,
  token_hash VARCHAR(128),
  raw_token TEXT,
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
  qr_token VARCHAR(64) UNIQUE NOT NULL,
  poll_token VARCHAR(64) UNIQUE NOT NULL,
  device_id VARCHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  device_token TEXT
);

CREATE TABLE IF NOT EXISTS media (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL,
  mime VARCHAR(64) NOT NULL,
  size BIGINT NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  path TEXT NOT NULL,
  thumbnail_path TEXT,
  meta JSONB,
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
  detail JSONB,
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
  details JSONB,
  ts BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS signing_keys (
  kid VARCHAR(64) PRIMARY KEY,
  enc_private TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_nonces_exp ON nonces (expires_at);
CREATE INDEX IF NOT EXISTS idx_screens_device ON screens (device_id);
CREATE INDEX IF NOT EXISTS idx_pop_screen_started ON proof_of_play (screen_id, started_at);
