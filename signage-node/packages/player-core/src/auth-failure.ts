import type { AuthErrorBody, AuthErrorCode } from '@signage/protocol';

/**
 * N0-3 / ARCHITECTURE §6 / PROTOCOL_CONTRACT §3 & §10:
 * Klasifikasi deterministik atas kegagalan autentikasi perangkat.
 * Identitas perangkat (`player_config`, kunci ECDSA) TIDAK PERNAH dihapus otomatis oleh jalur ini.
 */
export type AuthVerdict = 'retry_now' | 'transient' | 'revoked' | 'unknown_device';

export type AuthStatus = 'OK' | 'IDENTITY_UNKNOWN' | 'REVOKED';

export interface AuthFailureInput {
  status: number;
  body?: Partial<AuthErrorBody> | null;
  consecutiveInvalidTokenCount?: number;
}

export interface AuthFailureClassification {
  verdict: AuthVerdict;
  code: AuthErrorCode | null;
  serverTimeMs?: number;
  reason: string;
}

const KNOWN_AUTH_ERROR_CODES = new Set<AuthErrorCode>([
  'bad_request_auth',
  'clock_skew',
  'device_not_found',
  'device_revoked',
  'invalid_token',
  'bad_signature',
  'nonce_reused',
  'device_not_paired'
]);

export function classifyAuthFailure(input: AuthFailureInput): AuthFailureClassification {
  const { status, body, consecutiveInvalidTokenCount = 0 } = input;
  const rawCode = typeof body?.code === 'string' ? body.code : null;
  const code: AuthErrorCode | null =
    rawCode && KNOWN_AUTH_ERROR_CODES.has(rawCode as AuthErrorCode)
      ? (rawCode as AuthErrorCode)
      : null;

  const serverTimeMs =
    typeof body?.server_time === 'number' && Number.isFinite(body.server_time) && body.server_time > 0
      ? body.server_time
      : undefined;

  const reason =
    typeof body?.error === 'string' && body.error.trim().length > 0
      ? body.error
      : `HTTP ${status}`;

  // Kontrak §3: klien baru yang menerima 401/404/409 tanpa `code` memperlakukannya `transient`
  if (!code) {
    return { verdict: 'transient', code: null, serverTimeMs, reason };
  }

  switch (code) {
    case 'clock_skew':
    case 'nonce_reused':
      return { verdict: 'retry_now', code, serverTimeMs, reason };

    case 'device_revoked':
      return { verdict: 'revoked', code, serverTimeMs, reason };

    case 'device_not_found':
    case 'device_not_paired':
      return { verdict: 'unknown_device', code, serverTimeMs, reason };

    case 'invalid_token':
      // Kontrak §3: transient, lalu perlakukan seperti device_not_found bila berulang >= 3 kali
      if (consecutiveInvalidTokenCount >= 3) {
        return { verdict: 'unknown_device', code, serverTimeMs, reason };
      }
      return { verdict: 'transient', code, serverTimeMs, reason };

    case 'bad_request_auth':
    case 'bad_signature':
    default:
      return { verdict: 'transient', code, serverTimeMs, reason };
  }
}
