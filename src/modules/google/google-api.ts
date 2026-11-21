import { ToolError } from '../agent/tools/types.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';

const TIMEOUT_MS = 15_000;
type Json = Record<string, unknown>;

/**
 * Authenticated Google REST calls with one error policy for every Google product:
 * 401 → connection marked broken (reconnect), 403 scope → permission error,
 * 404 → not found, 429/5xx/network → retryable. Statuses listed in `pass` are
 * returned to the caller instead (e.g. 409 on idempotent inserts).
 */
export class GoogleApi {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly fetchFn?: typeof fetch,
  ) {}

  async call(
    userId: string,
    req: {
      service: 'Gmail' | 'Calendar';
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
      url: string;
      body?: unknown;
      signal?: AbortSignal;
      pass?: number[];
    },
  ): Promise<{ status: number; json: Json }> {
    const code = req.service.toUpperCase();
    const token = await this.integrations.accessToken(userId, 'google');
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await (this.fetchFn ?? fetch)(req.url, {
        method: req.method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: req.body === undefined ? undefined : JSON.stringify(req.body),
        signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
      });
    } catch (err) {
      // Writes are made idempotent by their callers (Message-ID lookup, client event ids).
      throw new ToolError(
        'retryable',
        timeout.aborted ? `${code}_TIMEOUT` : `${code}_UNREACHABLE`,
        `${req.service} did not respond: ${(err as Error).message}`,
      );
    }
    const json = res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Json);
    if (res.ok || req.pass?.includes(res.status)) return { status: res.status, json };

    const message =
      ((json.error as Json | undefined)?.message as string | undefined)?.slice(0, 300) ??
      `HTTP ${res.status}`;
    if (res.status === 401) {
      await this.integrations.markAuthFailed(userId, 'google', 'Google rejected the access token');
      throw new ToolError(
        'non_retryable',
        'INTEGRATION_NOT_CONNECTED',
        'Google access was revoked — please reconnect Google.',
      );
    }
    if (res.status === 403 && /insufficient|scope|permission/i.test(message)) {
      throw new ToolError(
        'non_retryable',
        'GOOGLE_PERMISSION',
        `Jarvis lacks ${req.service} permission — reconnect Google and allow ${req.service} access.`,
      );
    }
    if (res.status === 404 || res.status === 410)
      throw new ToolError('non_retryable', `${code}_NOT_FOUND`, `${req.service}: ${message}`);
    if (res.status === 429 || res.status >= 500)
      throw new ToolError(
        'retryable',
        `${code}_UNAVAILABLE`,
        `${req.service} is busy (${res.status})`,
      );
    throw new ToolError(
      'non_retryable',
      `${code}_INVALID_REQUEST`,
      `${req.service} rejected the request: ${message}`,
    );
  }
}
