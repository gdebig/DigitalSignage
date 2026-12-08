/**
 * Shared protocol constants as defined in PROTOCOL_CONTRACT.md §2
 */
export const PROTOCOL_VERSION = 1;
export const WS_SUBPROTOCOL = 'signage.v1';

export const HEARTBEAT_INTERVAL_SECONDS = 30;
export const HEARTBEAT_JITTER_RATIO = 0.1; // ±10%
export const OFFLINE_THRESHOLD_SECONDS = 90; // 3 intervals
export const WS_PING_INTERVAL_SECONDS = 25;
export const HELLO_TIMEOUT_SECONDS = 5;

export const BACKOFF_INITIAL_SECONDS = 1;
export const BACKOFF_MAX_SECONDS = 60;
export const BACKOFF_JITTER_RATIO = 0.2; // 20%
export const BOOT_JITTER_MAX_SECONDS = 15; // 0–15s random boot jitter
export const POLLING_INTERVAL_SECONDS = 30;
export const WS_RECONNECT_LONG_INTERVAL_SECONDS = 300; // 5 minutes

export const OFFLINE_EVENT_QUEUE_MAX = 1000;
export const CLOCK_SKEW_TOLERANCE_SECONDS = 300; // ±5 minutes (300 seconds)

export const DOWNLOAD_PARALLEL_DEFAULT = 2;
export const ASSET_GC_GRACE_PERIOD_HOURS = 24;

export const PIN_MIN_DIGITS = 6;
export const PIN_MAX_FAILED_ATTEMPTS = 5;
export const PIN_LOCKOUT_INITIAL_MINUTES = 5;
export const PIN_PBKDF2_ITERATIONS = 600000;

export const PAIRING_LONG_POLL_TIMEOUT_SECONDS = 25;
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_EXPIRY_MINUTES = 15;
export const PAIRING_RATE_LIMIT_MAX_PER_MINUTE = 10;
