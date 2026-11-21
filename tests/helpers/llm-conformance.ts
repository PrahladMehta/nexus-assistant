import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmClient } from '../../src/modules/agent/llm/client.js';
import { LlmError } from '../../src/modules/agent/llm/errors.js';
import type { LlmProvider } from '../../src/modules/agent/llm/types.js';

/** Transport-level scenarios every provider must handle identically. */
export type Scenario =
  | { kind: 'json'; value: unknown }
  | { kind: 'text'; text: string }
  | { kind: 'status'; status: number; retryAfterSec?: number }
  | { kind: 'hang' }
  | { kind: 'network' };

export interface RecordedCall {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

/** A fetch double that plays scenarios in order through a provider-specific responder. */
export function scenarioFetch(
  scenarios: Scenario[],
  respond: (scenario: Extract<Scenario, { kind: 'json' | 'text' }>) => unknown,
  errorBody: (status: number) => unknown = (status) => ({ error: { message: `status ${status}` } }),
): { fetchFn: typeof fetch; calls: RecordedCall[] } {
  const queue = [...scenarios];
  const calls: RecordedCall[] = [];
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(input), init, body: JSON.parse(String(init.body ?? '{}')) });
    const scenario = queue.shift();
    if (!scenario) throw new Error('scenarioFetch: no scenario left');
    switch (scenario.kind) {
      case 'network':
        throw new TypeError('fetch failed');
      case 'hang':
        return new Promise<Response>((_, reject) => {
          const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
          if (init.signal?.aborted) return abort();
          init.signal?.addEventListener('abort', abort, { once: true });
        });
      case 'status':
        return new Response(JSON.stringify(errorBody(scenario.status)), {
          status: scenario.status,
          headers: {
            'content-type': 'application/json',
            ...(scenario.retryAfterSec !== undefined
              ? { 'retry-after': String(scenario.retryAfterSec) }
              : {}),
          },
        });
      default:
        return new Response(JSON.stringify(respond(scenario)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
    }
  }) as typeof fetch;
  return { fetchFn, calls };
}

const Answer = z.object({ intent: z.string(), amount: z.number() });

function clientFor(
  provider: LlmProvider,
  opts: Partial<ConstructorParameters<typeof LlmClient>[2]> = {},
) {
  return new LlmClient(
    provider,
    { planner: 'model-planner', fast: 'model-fast' },
    {
      timeoutMs: 1_000,
      maxRetries: 2,
      baseBackoffMs: 1,
      maxInlineBackoffMs: 5_000,
      sleep: async () => {},
      ...opts,
    },
  );
}

/**
 * The shared contract for every LlmProvider. A new provider is "done" when this passes.
 */
export function describeProviderConformance(
  name: string,
  makeProvider: (scenarios: Scenario[]) => LlmProvider,
): void {
  describe(`${name} provider conformance`, () => {
    it('returns validated structured output with usage', async () => {
      const client = clientFor(
        makeProvider([{ kind: 'json', value: { intent: 'add_expense', amount: 450 } }]),
      );
      const res = await client.generateStructured(Answer, {
        modelRole: 'fast',
        messages: [
          { role: 'system', content: 'Classify.' },
          { role: 'user', content: 'Spent 450 on lunch' },
        ],
      });
      expect(res.value).toEqual({ intent: 'add_expense', amount: 450 });
      expect(res.usage.inputTokens).toBeGreaterThan(0);
      expect(res.usage.outputTokens).toBeGreaterThan(0);
      expect(res.calls).toBe(1);
    });

    it('returns plain text', async () => {
      const client = clientFor(makeProvider([{ kind: 'text', text: 'Hello there' }]));
      const res = await client.generateText({
        modelRole: 'planner',
        messages: [{ role: 'user', content: 'Hi' }],
      });
      expect(res.value).toBe('Hello there');
    });

    it('retries rate limits and server errors, then succeeds', async () => {
      const client = clientFor(
        makeProvider([
          { kind: 'status', status: 429, retryAfterSec: 0 },
          { kind: 'status', status: 503 },
          { kind: 'text', text: 'ok' },
        ]),
      );
      const res = await client.generateText({
        modelRole: 'fast',
        messages: [{ role: 'user', content: 'x' }],
      });
      expect(res.value).toBe('ok');
      expect(res.calls).toBe(3);
    });

    it('does not retry invalid requests', async () => {
      const client = clientFor(
        makeProvider([
          { kind: 'status', status: 400 },
          { kind: 'text', text: 'never' },
        ]),
      );
      const err = await client
        .generateText({ modelRole: 'fast', messages: [{ role: 'user', content: 'x' }] })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LlmError);
      expect((err as LlmError).kind).toBe('invalid_request');
      expect((err as LlmError).retryable).toBe(false);
    });

    it('classifies auth failures', async () => {
      const client = clientFor(makeProvider([{ kind: 'status', status: 401 }]));
      await expect(
        client.generateText({ modelRole: 'fast', messages: [{ role: 'user', content: 'x' }] }),
      ).rejects.toMatchObject({ kind: 'auth' });
    });

    it('maps network failures to unavailable after retries', async () => {
      const client = clientFor(
        makeProvider([{ kind: 'network' }, { kind: 'network' }, { kind: 'network' }]),
      );
      await expect(
        client.generateText({ modelRole: 'fast', messages: [{ role: 'user', content: 'x' }] }),
      ).rejects.toMatchObject({ kind: 'unavailable' });
    });

    it('enforces the timeout', async () => {
      const client = clientFor(makeProvider([{ kind: 'hang' }]), { timeoutMs: 30, maxRetries: 0 });
      await expect(
        client.generateText({ modelRole: 'fast', messages: [{ role: 'user', content: 'x' }] }),
      ).rejects.toMatchObject({ kind: 'timeout' });
    });

    it('honours caller cancellation without retrying', async () => {
      const controller = new AbortController();
      const client = clientFor(makeProvider([{ kind: 'hang' }, { kind: 'text', text: 'never' }]));
      const pending = client.generateText({
        modelRole: 'fast',
        messages: [{ role: 'user', content: 'x' }],
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 10);
      await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    });
  });
}
