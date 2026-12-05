import { describe, expect, it } from 'vitest';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, type BaseMessage } from '@langchain/core/messages';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { LangChainProvider, toLlmError } from '../../src/modules/agent/llm/providers/langchain.js';
import { LlmClient } from '../../src/modules/agent/llm/client.js';
import { z } from 'zod';

const signal = new AbortController().signal;
const req = (extra: object = {}) => ({
  model: 'm',
  modelRole: 'planner' as const,
  messages: [
    { role: 'system' as const, content: 'Be brief.' },
    { role: 'user' as const, content: 'hi' },
  ],
  signal,
  ...extra,
});

/** A minimal chat model double: records what it was sent, replies as scripted. */
function stubModel(opts: { reply?: AIMessage; chunks?: AIMessageChunk[]; error?: unknown }) {
  const seen: BaseMessage[][] = [];
  const model = {
    invoke: async (messages: BaseMessage[]) => {
      seen.push(messages);
      if (opts.error) throw opts.error;
      return opts.reply!;
    },
    stream: async (messages: BaseMessage[]) => {
      seen.push(messages);
      if (opts.error) throw opts.error;
      return (async function* () {
        yield* opts.chunks!;
      })();
    },
  };
  return { model: model as unknown as BaseChatModel, seen };
}

describe('LangChainProvider', () => {
  it('works with a real LangChain chat model', async () => {
    const provider = new LangChainProvider(
      'fake',
      () => new FakeListChatModel({ responses: ['{"ok":true}'] }),
    );
    const client = new LlmClient(provider, { planner: 'p', fast: 'f' });
    const res = await client.generateStructured(z.object({ ok: z.boolean() }), {
      modelRole: 'planner',
      messages: [{ role: 'user', content: 'go' }],
    });
    expect(res.value).toEqual({ ok: true });
  });

  it('sends one system message (with the JSON schema) and maps usage and stop reason', async () => {
    const { model, seen } = stubModel({
      reply: new AIMessage({
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'text', text: '{"a":1}' },
        ],
        response_metadata: { model: 'claude-opus-5-5', stop_reason: 'max_tokens' },
        usage_metadata: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      }),
    });
    const res = await new LangChainProvider('anthropic', () => model).generate(
      req({ jsonSchema: { type: 'object' } }),
    );
    expect(res).toEqual({
      text: '{"a":1}',
      model: 'claude-opus-5-5',
      finishReason: 'length',
      usage: { inputTokens: 10, outputTokens: 4 },
    });
    const [system, user] = seen[0]!;
    expect(system!.getType()).toBe('system');
    expect(String(system!.content)).toContain('Be brief.');
    expect(String(system!.content)).toContain('JSON Schema');
    expect(user!.getType()).toBe('human');
  });

  it('streams text deltas and restarts when a refusal fallback takes over', async () => {
    const { model } = stubModel({
      chunks: [
        new AIMessageChunk({ content: [{ type: 'text', text: 'Declined par' }] }),
        new AIMessageChunk({ content: [{ type: 'fallback', from: {}, to: {} } as never] }),
        new AIMessageChunk({ content: [{ type: 'text', text: 'Rescued ' }] }),
        new AIMessageChunk({
          content: [{ type: 'text', text: 'answer' }],
          response_metadata: { stop_reason: 'end_turn' },
          usage_metadata: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        }),
      ],
    });
    const events: string[] = [];
    const res = await new LangChainProvider('anthropic', () => model).generate(
      req({
        stream: {
          onText: (d: string) => events.push(`text:${d}`),
          onRestart: () => events.push('restart'),
        },
      }),
    );
    expect(events).toEqual(['text:Declined par', 'restart', 'text:Rescued ', 'text:answer']);
    expect(res.text).toBe('Rescued answer');
    expect(res.finishReason).toBe('stop');
  });

  it('reports refusals as safety', async () => {
    const { model } = stubModel({
      reply: new AIMessage({ content: '', response_metadata: { stop_reason: 'refusal' } }),
    });
    const res = await new LangChainProvider('anthropic', () => model).generate(req());
    expect(res.finishReason).toBe('safety');
  });

  it('maps SDK errors onto retryable / non-retryable kinds', () => {
    const headers = new Headers({ 'retry-after': '2' });
    expect(toLlmError({ status: 429, message: 'slow down', headers }, 'x')).toMatchObject({
      kind: 'rate_limited',
      retryable: true,
      details: { status: 429, retryAfterMs: 2000 },
    });
    expect(toLlmError({ status: 401, message: 'bad key' }, 'x').kind).toBe('auth');
    expect(toLlmError({ status: 529, message: 'overloaded' }, 'x').kind).toBe('unavailable');
    expect(toLlmError({ status: 400, message: 'nope' }, 'x').kind).toBe('invalid_request');
    expect(toLlmError({ name: 'AbortError', message: 'x' }, 'x').kind).toBe('aborted');
    expect(toLlmError({ lc_error_code: 'MODEL_AUTHENTICATION', message: 'x' }, 'x').kind).toBe(
      'auth',
    );
    expect(toLlmError(new TypeError('fetch failed'), 'x').kind).toBe('unavailable');
  });

  it('builds each chat model once per model and role', async () => {
    let built = 0;
    const provider = new LangChainProvider('fake', () => {
      built += 1;
      return new FakeListChatModel({ responses: ['a', 'b', 'c'] });
    });
    await provider.generate(req());
    await provider.generate(req());
    await provider.generate(req({ modelRole: 'fast' }));
    expect(built).toBe(2);
  });
});
