import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmClient } from '../../src/modules/agent/llm/client.js';
import { LlmError } from '../../src/modules/agent/llm/errors.js';
import { extractJson, toLlmJsonSchema } from '../../src/modules/agent/llm/json.js';
import { fitHistory } from '../../src/modules/agent/llm/context-window.js';
import { ScriptedProvider } from '../../src/modules/agent/llm/providers/scripted.js';
import type { LlmCallRecord } from '../../src/modules/agent/llm/types.js';
import { loadConfig } from '../../src/config/env.js';

const Plan = z.object({
  action: z.enum(['execute', 'respond']),
  steps: z.array(z.object({ tool: z.string() })).default([]),
});

function setup(steps: ConstructorParameters<typeof ScriptedProvider>[0], opts = {}) {
  const provider = new ScriptedProvider(steps);
  const records: LlmCallRecord[] = [];
  const sleeps: number[] = [];
  const client = new LlmClient(
    provider,
    { planner: 'p-model', fast: 'f-model' },
    {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
      observer: (r) => records.push(r),
      ...opts,
    },
  );
  return { provider, client, records, sleeps };
}

const ask = {
  modelRole: 'planner' as const,
  messages: [{ role: 'user' as const, content: 'plan it' }],
};

describe('LlmClient.generateStructured', () => {
  it('parses JSON wrapped in code fences and applies schema defaults', async () => {
    const { client } = setup([{ text: 'Sure!\n```json\n{"action":"respond"}\n```' }]);
    const res = await client.generateStructured(Plan, ask);
    expect(res.value).toEqual({ action: 'respond', steps: [] });
  });

  it('repairs once: shows the model its invalid output and the validation errors', async () => {
    const { client, provider } = setup([
      { json: { action: 'dance' } },
      { json: { action: 'execute', steps: [{ tool: 'x' }] } },
    ]);
    const res = await client.generateStructured(Plan, ask);
    expect(res.value.action).toBe('execute');
    expect(res.calls).toBe(2);
    expect(res.usage.inputTokens).toBeGreaterThan(0);

    const repair = provider.requests[1]!.messages;
    expect(repair.at(-2)).toEqual({ role: 'assistant', content: '{"action":"dance"}' });
    expect(repair.at(-1)!.content).toMatch(/action/);
    expect(repair.at(-1)!.content).toMatch(/only a single JSON value/);
  });

  it('fails with invalid_output when the repair is also invalid', async () => {
    const { client } = setup([{ text: 'not json' }, { text: 'still not json' }]);
    await expect(client.generateStructured(Plan, ask)).rejects.toMatchObject({
      kind: 'invalid_output',
    });
  });

  it('asks for conciseness when output was truncated', async () => {
    const { client, provider } = setup([
      { text: '{"action":"exe', finishReason: 'length' },
      { json: { action: 'respond' } },
    ]);
    await client.generateStructured(Plan, ask);
    expect(provider.requests[1]!.messages.at(-1)!.content).toMatch(/cut off/);
  });

  it('sends the JSON schema and the role-mapped model to the provider', async () => {
    const { client, provider } = setup([{ json: { action: 'respond' } }]);
    await client.generateStructured(Plan, { ...ask, modelRole: 'fast' });
    expect(provider.requests[0]!.model).toBe('f-model');
    expect(provider.requests[0]!.jsonSchema).toMatchObject({
      type: 'object',
      required: ['action'],
    });
  });
});

describe('LlmClient retries', () => {
  it('uses exponential backoff and records every attempt', async () => {
    const { client, sleeps, records } = setup([
      { error: new LlmError('unavailable', '503') },
      { error: new LlmError('unavailable', '503') },
      { text: 'ok' },
    ]);
    await client.generateText(ask);
    expect(sleeps).toEqual([500, 1000]);
    expect(records.map((r) => [r.attempt, r.error?.kind ?? null])).toEqual([
      [1, 'unavailable'],
      [2, 'unavailable'],
      [3, null],
    ]);
    expect(records[2]).toMatchObject({
      provider: 'scripted',
      model: 'p-model',
      modelRole: 'planner',
      finishReason: 'stop',
    });
  });

  it('honours Retry-After, but surfaces waits too long to sleep inline', async () => {
    const short = setup([
      { error: new LlmError('rate_limited', '429', { retryAfterMs: 2000 }) },
      { text: 'ok' },
    ]);
    await short.client.generateText(ask);
    expect(short.sleeps).toEqual([2000]);

    const long = setup([
      { error: new LlmError('rate_limited', '429', { retryAfterMs: 60_000 }) },
      { text: 'never' },
    ]);
    await expect(long.client.generateText(ask)).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(long.provider.remaining).toBe(1);
  });

  it('stops after maxRetries', async () => {
    const { client, provider } = setup(
      Array.from({ length: 5 }, () => ({ error: new LlmError('timeout', 't') })),
      { maxRetries: 1 },
    );
    await expect(client.generateText(ask)).rejects.toMatchObject({ kind: 'timeout' });
    expect(provider.requests).toHaveLength(2);
  });

  it('wraps unexpected provider exceptions as non-retryable unknown errors', async () => {
    const { client } = setup([
      () => {
        throw new Error('boom');
      },
    ]);
    await expect(client.generateText(ask)).rejects.toMatchObject({
      kind: 'unknown',
      retryable: false,
    });
  });
});

describe('json helpers', () => {
  it('extracts JSON from noisy text', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here you go: {"a":[1,2]} hope that helps')).toEqual({ a: [1, 2] });
    expect(() => extractJson('no json here')).toThrow();
  });

  it('builds an input-side JSON schema without $schema', () => {
    const schema = toLlmJsonSchema(
      z.object({ n: z.number().default(1), s: z.string().transform((v) => v.length) }),
    );
    expect(schema.$schema).toBeUndefined();
    expect(schema).toMatchObject({
      type: 'object',
      properties: { n: { type: 'number' }, s: { type: 'string' } },
    });
  });
});

describe('fitHistory', () => {
  const msg = (n: number, size = 40) => ({
    role: 'user' as const,
    content: `${n}`.padEnd(size, '.'),
  });

  it('keeps the newest messages within budget in chronological order', () => {
    const history = [1, 2, 3, 4, 5].map((n) => msg(n)); // 14 tokens each
    const fitted = fitHistory(history, 30);
    expect(fitted.messages.map((m) => m.content[0])).toEqual(['4', '5']);
    expect(fitted.dropped).toBe(3);
    expect(fitted.tokens).toBeLessThanOrEqual(30);
  });

  it('keeps everything when it fits', () => {
    const fitted = fitHistory([msg(1), msg(2)], 1000);
    expect(fitted.messages).toHaveLength(2);
    expect(fitted.dropped).toBe(0);
  });

  it('always keeps (and truncates) the latest message', () => {
    const fitted = fitHistory([msg(1), msg(2, 4000)], 50);
    expect(fitted.messages).toHaveLength(1);
    expect(fitted.messages[0]!.content).toMatch(/\[truncated\]$/);
    expect(fitted.dropped).toBe(1);
  });

  it('handles empty history', () => {
    expect(fitHistory([], 100)).toEqual({ messages: [], dropped: 0, tokens: 0 });
  });
});

describe('LLM config', () => {
  const base = {
    NODE_ENV: 'development',
    APP_ENV: 'local',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    DATABASE_URL: 'postgres://u:p@localhost/db',
    ENCRYPTION_KEYS: 'v1:dGVzdC1vbmx5LWtleS1ub3QtZm9yLXByb2R1Y3Rpb24=',
  };

  it('defaults to Ollama with role-mapped models', () => {
    expect(loadConfig(base).llm).toMatchObject({
      provider: 'ollama',
      models: { planner: 'qwen3:8b' },
    });
  });

  it('requires an API key for Gemini', () => {
    expect(() => loadConfig({ ...base, LLM_PROVIDER: 'gemini' })).toThrow(/GEMINI_API_KEY/);
    expect(loadConfig({ ...base, LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' }).llm).toMatchObject({
      provider: 'gemini',
      models: { planner: 'gemini-3.5-flash', fast: 'gemini-3.5-flash-lite' },
      thinking: { 'gemini-3.5-flash': 'low', 'gemini-3.5-flash-lite': 'minimal' },
    });
    expect(
      loadConfig({
        ...base,
        LLM_PROVIDER: 'gemini',
        GEMINI_API_KEY: 'k',
        GEMINI_PLANNER_THINKING: 'default',
      }).llm,
    ).toMatchObject({ thinking: { 'gemini-3.5-flash-lite': 'minimal' } });
  });

  it('only allows the scripted provider in tests', () => {
    expect(() => loadConfig({ ...base, LLM_PROVIDER: 'scripted' })).toThrow(/APP_ENV=test/);
  });
});
