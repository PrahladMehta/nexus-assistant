/**
 * Single redaction policy shared by logs, audit metadata and (later) agent traces.
 */
// Matches on key suffix so `accessToken`, `client_secret`, `newPassword` are caught but
// `tokenCount` / `inputTokens` (usage metrics) are not.
const SENSITIVE_KEY =
  /(password|passwd|secret|token|api[-_]?key|authorization|cookie|code[-_]?verifier|credentials?|signature)$/i;

export const REDACTED = '[REDACTED]';

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 8) return '[TRUNCATED]' as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveKey(k) ? REDACTED : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

/** pino `redact.paths` for request/response logging. */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
];
