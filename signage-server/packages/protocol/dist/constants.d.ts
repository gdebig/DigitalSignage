/**
 * Shared protocol constants as defined in PROTOCOL_CONTRACT.md §2
 */
export declare const PROTOCOL_VERSION = 1;
export declare const WS_SUBPROTOCOL = "signage.v1";
export declare const HEARTBEAT_INTERVAL_SECONDS = 30;
export declare const HEARTBEAT_JITTER_RATIO = 0.1;
export declare const OFFLINE_THRESHOLD_SECONDS = 90;
export declare const WS_PING_INTERVAL_SECONDS = 25;
export declare const HELLO_TIMEOUT_SECONDS = 5;
export declare const BACKOFF_INITIAL_SECONDS = 1;
export declare const BACKOFF_MAX_SECONDS = 60;
export declare const BACKOFF_JITTER_RATIO = 0.2;
export declare const WS_RECONNECT_LONG_INTERVAL_SECONDS = 300;
export declare const OFFLINE_EVENT_QUEUE_MAX = 1000;
export declare const CLOCK_SKEW_TOLERANCE_SECONDS = 300;
export declare const DOWNLOAD_PARALLEL_DEFAULT = 2;
export declare const ASSET_GC_GRACE_PERIOD_HOURS = 24;
export declare const PIN_MIN_DIGITS = 6;
export declare const PIN_MAX_FAILED_ATTEMPTS = 5;
export declare const PIN_LOCKOUT_INITIAL_MINUTES = 5;
export declare const PIN_PBKDF2_ITERATIONS = 600000;
export declare const PAIRING_LONG_POLL_TIMEOUT_SECONDS = 25;
export declare const PAIRING_CODE_LENGTH = 6;
export declare const PAIRING_CODE_EXPIRY_MINUTES = 15;
//# sourceMappingURL=constants.d.ts.map