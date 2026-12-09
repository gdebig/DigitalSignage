const SENSITIVE_KEY_PATTERN =
  /^(?:.*(?:token|password|passwd|secret|pin|authorization|cookie|private_?key|x-signage-host|x-csrf-token|api_?key).*|d)$/i;

const REDACTED = '[REDACTED]';

function redactStringValue(input: string): string {
  let out = input;
  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED
  );
  // Device / poll / bearer tokens
  out = out.replace(/\b(?:dev_tok|poll_tok|enr_tok)_[A-Za-z0-9._-]+\b/g, REDACTED);
  // Authorization headers embedded in log strings
  out = out.replace(
    /\b(Authorization\s*:\s*(?:Device|Bearer|Poll|Basic)\s+)[^\s,;"']+/gi,
    `$1${REDACTED}`
  );
  // Tokenized query parameters in URLs (?token=..., &secret=..., &key=..., &pin=...)
  out = out.replace(
    /([?&](?:token|access_token|device_token|secret|key|pin|auth|password)=)[^&#\s"']+/gi,
    `$1${REDACTED}`
  );
  return out;
}

/**
 * SN1-10 / ND-18: Meredaksi token, kunci privat (PEM/JWK `d`), PIN, header rahasia,
 * dan parameter URL bertoken secara rekursif sebelum masuk ke log atau antrean telemetri.
 */
export function redactNodeSecrets<T>(value: T, depth = 0): T {
  if (depth > 16 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactStringValue(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactNodeSecrets(item, depth + 1)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactNodeSecrets(v, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}
