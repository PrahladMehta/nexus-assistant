/**
 * Normalised LLM error classes. Providers map vendor errors onto these so retry and
 * tracing logic is written once.
 */
export type LlmErrorKind =
  | 'timeout' // our deadline passed — retryable
  | 'aborted' // caller cancelled — never retried
  | 'rate_limited' // 429 — retryable, may carry retryAfterMs
  | 'unavailable' // 5xx / network — retryable
  | 'auth' // 401/403 — configuration problem
  | 'invalid_request' // 400 — our bug, not retryable
  | 'content_filtered' // provider safety block
  | 'invalid_output' // structured output failed validation after repair
  | 'unknown';

const RETRYABLE: ReadonlySet<LlmErrorKind> = new Set(['timeout', 'rate_limited', 'unavailable']);

export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly details: { status?: number; retryAfterMs?: number; provider?: string } = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'LlmError';
  }

  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

export function errorKindForStatus(status: number): LlmErrorKind {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status >= 500) return 'unavailable';
  if (status >= 400) return 'invalid_request';
  return 'unknown';
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** Wraps fetch failures: abort → aborted, anything else → unavailable (network). */
export function fromFetchFailure(err: unknown, provider: string): LlmError {
  if (err instanceof LlmError) return err;
  const name = (err as { name?: string })?.name;
  if (name === 'AbortError' || name === 'TimeoutError') {
    return new LlmError('aborted', `${provider} request aborted`, { provider }, { cause: err });
  }
  return new LlmError(
    'unavailable',
    `${provider} request failed: ${(err as Error)?.message ?? 'network error'}`,
    { provider },
    { cause: err },
  );
}

/** Builds an LlmError from a non-2xx HTTP response without leaking the body into the message. */
export async function fromHttpResponse(res: Response, provider: string): Promise<LlmError> {
  let detail = '';
  try {
    const body = (await res.json()) as { error?: { message?: string } | string };
    const msg = typeof body.error === 'string' ? body.error : body.error?.message;
    if (msg) detail = `: ${msg.slice(0, 300)}`;
  } catch {
    // body not JSON — ignore
  }
  return new LlmError(
    errorKindForStatus(res.status),
    `${provider} returned HTTP ${res.status}${detail}`,
    {
      status: res.status,
      retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
      provider,
    },
  );
}
