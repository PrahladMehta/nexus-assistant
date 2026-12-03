import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmClient } from '../../src/modules/agent/llm/client.js';
import { LlmError } from '../../src/modules/agent/llm/errors.js';
import { GeminiProvider } from '../../src/modules/agent/llm/providers/gemini.js';
import { OllamaProvider } from '../../src/modules/agent/llm/providers/ollama.js';
import { ScriptedProvider } from '../../src/modules/agent/llm/providers/scripted.js';
import { createLlmProvider } from '../../src/modules/agent/llm/factory.js';
import {
  describeProviderConformance,
  scenarioFetch,
  type Scenario,
} from '../helpers/llm-conformance.js';

// ── Gemini ──────────────────────────────────────────────────────────
const geminiBody = (text: string, extra: Record<string, unknown> = {}) => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 },
  modelVersion: 'gemini-test-001',
  ...extra,
});

const gemini = (scenarios: Scenario[]) => {
  const { fetchFn, calls } = scenarioFetch(scenarios, (s) =>
    geminiBody(s.kind === 'json' ? JSON.stringify(s.value) : s.text),
  );
  return { provider: new GeminiProvider({ apiKey: 'test-key', fetchFn }), calls };
};

describeProviderConformance('gemini', (s) => gemini(s).provider);

describe('GeminiProvider', () => {
  const client = (p: GeminiProvider) =>
    new LlmClient(
      p,
      { planner: 'gemini-pro-x', fast: 'gemini-flash-x' },
      { sleep: async () => {} },
    );

  it('maps messages, system instruction and JSON schema onto generateContent', async () => {
    const { provider, calls } = gemini([{ kind: 'json', value: { ok: true } }]);
    await client(provider).generateStructured(z.object({ ok: z.boolean() }), {
      modelRole: 'planner',
      temperature: 0.2,
      maxOutputTokens: 500,
      messages: [
        { role: 'system', content: 'Be terse.' },
        { role: 'user', content: 'Q1' },
        { role: 'assistant', content: 'A1' },
        { role: 'user', content: 'Q2' },
      ],
    });
    const [call] = calls;
    expect(call!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro-x:generateContent',
    );
    expect(call!.url).not.toContain('test-key');
    expect((call!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
    expect(call!.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'Be terse.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Q1' }] },
        { role: 'model', parts: [{ text: 'A1' }] },
        { role: 'user', parts: [{ text: 'Q2' }] },
      ],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 500,
        responseMimeType: 'application/json',
        responseJsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      },
    });
  });

  it('drops thought parts and counts thinking tokens as output', async () => {
    const fetchFn = (async () =>
      Response.json({
        candidates: [
          {
            content: { parts: [{ text: 'internal reasoning', thought: true }, { text: 'answer' }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 40 },
      })) as typeof fetch;
    const res = await client(new GeminiProvider({ apiKey: 'k', fetchFn })).generateText({
      modelRole: 'fast',
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(res.value).toBe('answer');
    expect(res.usage).toEqual({ inputTokens: 5, outputTokens: 42 });
  });

  it('sends the configured thinkingLevel only for listed models', async () => {
    const bodies: Record<string, { generationConfig: Record<string, unknown> }> = {};
    const fetchFn = (async (url: string, init: RequestInit) => {
      bodies[decodeURIComponent(url.split('/models/')[1]!.split(':')[0]!)] = JSON.parse(
        String(init.body),
      );
      return Response.json(geminiBody('ok'));
    }) as typeof fetch;
    const provider = new GeminiProvider({
      apiKey: 'k',
      fetchFn,
      thinking: { 'gemini-planner': 'low' },
    });
    const signal = AbortSignal.timeout(5000);
    const messages = [{ role: 'user' as const, content: 'x' }];
    await provider.generate({ model: 'gemini-planner', modelRole: 'planner', messages, signal });
    await provider.generate({ model: 'gemini-other', modelRole: 'fast', messages, signal });
    expect(bodies['gemini-planner']!.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: 'low',
    });
    expect(bodies['gemini-other']!.generationConfig.thinkingConfig).toBeUndefined();
  });

  it('streams via streamGenerateContent (SSE), forwarding text and merging the response', async () => {
    const sse = [
      { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }] } }] },
      { candidates: [{ content: { parts: [{ text: '{"message":"Hel' }] } }] },
      {
        candidates: [{ content: { parts: [{ text: 'lo"}' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, thoughtsTokenCount: 3 },
        modelVersion: 'gemini-stream-001',
      },
    ]
      .map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`)
      .join('');
    let url = '';
    const fetchFn = (async (u: string) => {
      url = u;
      const bytes = new TextEncoder().encode(sse);
      // Split at awkward places (mid-line) to exercise buffering.
      const body = new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 13) controller.enqueue(bytes.slice(i, i + 13));
          controller.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    const chunks: string[] = [];
    const res = await new GeminiProvider({ apiKey: 'k', fetchFn }).generate({
      model: 'gemini-x',
      modelRole: 'planner',
      messages: [{ role: 'user', content: 'x' }],
      signal: AbortSignal.timeout(5000),
      stream: { onText: (d) => chunks.push(d), onRestart: () => {} },
    });
    expect(url).toContain('/models/gemini-x:streamGenerateContent?alt=sse');
    expect(chunks).toEqual(['{"message":"Hel', 'lo"}']);
    expect(res).toEqual({
      text: '{"message":"Hello"}',
      model: 'gemini-stream-001',
      finishReason: 'stop',
      usage: { inputTokens: 9, outputTokens: 7 },
    });
  });

  it('surfaces safety blocks as content_filtered', async () => {
    const blocked = (async () =>
      Response.json({ promptFeedback: { blockReason: 'SAFETY' } })) as typeof fetch;
    await expect(
      client(new GeminiProvider({ apiKey: 'k', fetchFn: blocked })).generateText({
        modelRole: 'fast',
        messages: [{ role: 'user', content: 'x' }],
      }),
    ).rejects.toMatchObject({ kind: 'content_filtered' });

    const stopped = (async () =>
      Response.json({
        candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }],
      })) as typeof fetch;
    await expect(
      client(new GeminiProvider({ apiKey: 'k', fetchFn: stopped })).generateText({
        modelRole: 'fast',
        messages: [{ role: 'user', content: 'x' }],
      }),
    ).rejects.toMatchObject({ kind: 'content_filtered' });
  });

  it('batch-embeds with the requested dimensionality and checks the shape', async () => {
    let body: { requests: { outputDimensionality: number; model: string }[] } | undefined;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return Response.json({
        embeddings: [{ values: [0.1, 0.2, 0.3] }, { values: [0.4, 0.5, 0.6] }],
      });
    }) as typeof fetch;
    const provider = new GeminiProvider({ apiKey: 'k', fetchFn });
    const vectors = await provider.embed(['a', 'b'], {
      model: 'gemini-embedding-001',
      dimensions: 3,
      signal: new AbortController().signal,
    });
    expect(vectors).toHaveLength(2);
    expect(body!.requests[0]).toMatchObject({
      model: 'models/gemini-embedding-001',
      outputDimensionality: 3,
    });

    await expect(
      provider.embed(['a'], { model: 'm', dimensions: 768, signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(LlmError);
  });
});

// ── Ollama ──────────────────────────────────────────────────────────
const ollamaBody = (content: string) => ({
  model: 'qwen3:8b',
  message: { role: 'assistant', content },
  done: true,
  done_reason: 'stop',
  prompt_eval_count: 20,
  eval_count: 6,
});

const ollama = (scenarios: Scenario[]) => {
  const { fetchFn, calls } = scenarioFetch(
    scenarios,
    (s) => ollamaBody(s.kind === 'json' ? JSON.stringify(s.value) : s.text),
    (status) => ({ error: `status ${status}` }),
  );
  return { provider: new OllamaProvider({ baseUrl: 'http://ollama.test:11434/', fetchFn }), calls };
};

describeProviderConformance('ollama', (s) => ollama(s).provider);

describe('OllamaProvider', () => {
  it('sends a non-streaming chat with the JSON schema as format', async () => {
    const { provider, calls } = ollama([{ kind: 'json', value: { ok: true } }]);
    await new LlmClient(provider, { planner: 'qwen3:8b', fast: 'qwen3:8b' }).generateStructured(
      z.object({ ok: z.boolean() }),
      {
        modelRole: 'fast',
        temperature: 0,
        maxOutputTokens: 100,
        messages: [{ role: 'user', content: 'x' }],
      },
    );
    expect(calls[0]!.url).toBe('http://ollama.test:11434/api/chat');
    expect(calls[0]!.body).toMatchObject({
      model: 'qwen3:8b',
      stream: false,
      format: { type: 'object' },
      options: { temperature: 0, num_predict: 100 },
    });
  });

  it('strips inline <think> blocks', async () => {
    const { provider } = ollama([{ kind: 'text', text: '<think>hmm</think>\nFinal answer' }]);
    const res = await new LlmClient(provider, { planner: 'm', fast: 'm' }).generateText({
      modelRole: 'fast',
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(res.value).toBe('Final answer');
  });

  it('explains a missing model and an unreachable server', async () => {
    const { provider } = ollama([{ kind: 'status', status: 404 }]);
    const err = await provider
      .generate({
        modelRole: 'fast',
        model: 'nope',
        messages: [],
        signal: new AbortController().signal,
      })
      .catch((e: unknown) => e as LlmError);
    expect(err).toMatchObject({ kind: 'invalid_request' });
    expect((err as LlmError).message).toMatch(/ollama pull/);

    const down = ollama([{ kind: 'network' }]).provider;
    await expect(
      down.generate({
        modelRole: 'fast',
        model: 'm',
        messages: [],
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/ollama serve/);
  });
});

// ── Scripted ────────────────────────────────────────────────────────
describeProviderConformance(
  'scripted',
  (scenarios) =>
    new ScriptedProvider(
      scenarios.map((s) => {
        switch (s.kind) {
          case 'json':
            return { json: s.value };
          case 'text':
            return { text: s.text };
          case 'hang':
            return { hang: true as const };
          case 'network':
            return { error: new LlmError('unavailable', 'network') };
          case 'status': {
            const kind =
              s.status === 429
                ? 'rate_limited'
                : s.status >= 500
                  ? 'unavailable'
                  : s.status === 401
                    ? 'auth'
                    : 'invalid_request';
            return {
              error: new LlmError(kind, `status ${s.status}`, {
                retryAfterMs: s.retryAfterSec !== undefined ? s.retryAfterSec * 1000 : undefined,
              }),
            };
          }
        }
      }),
    ),
);

describe('createLlmProvider', () => {
  it('builds the configured provider', () => {
    const models = { planner: 'p', fast: 'f' };
    expect(
      createLlmProvider({
        provider: 'gemini',
        apiKey: 'k',
        baseUrl: 'https://x',
        timeoutMs: 1,
        maxRetries: 0,
        models,
      }).name,
    ).toBe('gemini');
    expect(
      createLlmProvider({
        provider: 'ollama',
        baseUrl: 'http://x',
        timeoutMs: 1,
        maxRetries: 0,
        models,
      }).name,
    ).toBe('ollama');
    expect(
      createLlmProvider({ provider: 'scripted', timeoutMs: 1, maxRetries: 0, models }).name,
    ).toBe('scripted');
  });
});
