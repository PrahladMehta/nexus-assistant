import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, userLlmKeys } from '../../src/db/schema/index.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';

const ANTHROPIC_KEY = 'sk-ant-api03-good-key-1234';
const OPENAI_KEY = 'sk-proj-good-key-5678';
/** Planner reply for "just answer" — the runner then needs no tools. */
const PLAN = JSON.stringify({ intent: 'chat', action: 'respond', message: 'Hi there!', steps: [] });

const sent: { url: string; headers: Headers; body: Record<string, unknown> | null }[] = [];
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(input instanceof Request ? input.headers : init.headers);
  const raw = input instanceof Request ? await input.text() : init.body;
  const body = raw ? (JSON.parse(String(raw)) as Record<string, unknown>) : null;
  sent.push({ url: url.toString(), headers, body });

  // Key + model checks (free model lookups).
  const m = /^\/v1\/models\/(.+)$/.exec(url.pathname);
  if (url.host === 'api.anthropic.com' && m) {
    if (headers.get('x-api-key') !== ANTHROPIC_KEY)
      return json(401, { type: 'error', error: { type: 'authentication_error' } });
    return m[1]!.startsWith('claude-') ? json(200, { id: m[1] }) : json(404, {});
  }
  if (url.host === 'api.openai.com' && m) {
    if (headers.get('authorization') !== `Bearer ${OPENAI_KEY}`) return json(401, {});
    return m[1]!.startsWith('gpt-') ? json(200, { id: m[1] }) : json(404, {});
  }
  // Generation.
  if (url.host === 'api.anthropic.com' && url.pathname === '/v1/messages') {
    return json(200, {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: body!.model,
      content: [{ type: 'text', text: PLAN }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 7 },
    });
  }
  // LangChain uses OpenAI's Responses API.
  if (url.host === 'api.openai.com' && url.pathname === '/v1/responses') {
    return json(200, {
      id: 'resp_1',
      object: 'response',
      created_at: 1,
      status: 'completed',
      model: body!.model,
      output: [
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: PLAN, annotations: [] }],
        },
      ],
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    });
  }
  return json(404, { error: `unexpected ${url}` });
}) as typeof fetch;

const ctx = createTestContext(
  (config) => {
    config.llmRequireUserKey = true;
  },
  { fetchFn },
);
let token: string;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  sent.length = 0;
  ({ token, userId } = await registerUser(ctx.app));
});
afterAll(() => ctx.close());

const put = (provider: string, body: object) =>
  request(ctx.app).put(`/api/llm-keys/${provider}`).set(bearer(token)).send(body);
const run = (message: string) =>
  request(ctx.app).post('/api/agent/run').set(bearer(token)).send({ message });

describe('bring your own key: storing keys', () => {
  it('lists providers with defaults and no keys at first', async () => {
    const res = await request(ctx.app).get('/api/llm-keys').set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.data.required).toBe(true);
    expect(res.body.data.keys).toEqual([]);
    expect(res.body.data.providers.map((p: { id: string }) => p.id)).toEqual([
      'anthropic',
      'openai',
      'gemini',
    ]);
    expect(res.body.data.providers[0].defaults).toEqual({
      planner: 'claude-opus-5-5',
      fast: 'claude-haiku-5-5',
    });
  });

  it('checks the key, stores it encrypted, never returns it, and makes the first active', async () => {
    const res = await put('anthropic', { apiKey: ANTHROPIC_KEY });
    expect(res.status).toBe(200);
    expect(res.body.data.key).toEqual({
      provider: 'anthropic',
      label: 'Anthropic (Claude)',
      keyHint: '1234',
      plannerModel: 'claude-opus-5-5',
      fastModel: 'claude-haiku-5-5',
      active: true,
      updatedAt: expect.any(String),
    });
    expect(JSON.stringify(res.body)).not.toContain(ANTHROPIC_KEY);
    // Both models were looked up with the key.
    expect(sent.map((s) => s.url)).toEqual([
      'https://api.anthropic.com/v1/models/claude-opus-5-5',
      'https://api.anthropic.com/v1/models/claude-haiku-5-5',
    ]);
    const [row] = await ctx.db.select().from(userLlmKeys).where(eq(userLlmKeys.userId, userId));
    expect(row!.apiKeyEnc.toString('utf8')).not.toContain(ANTHROPIC_KEY);
    const audit = await ctx.db.select().from(auditLogs).where(eq(auditLogs.userId, userId));
    expect(JSON.stringify(audit)).not.toContain(ANTHROPIC_KEY);
  });

  it('rejects a bad key or an unknown model without storing anything', async () => {
    const bad = await put('anthropic', { apiKey: 'sk-ant-wrong-key' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain('rejected this API key');
    const model = await put('anthropic', { apiKey: ANTHROPIC_KEY, plannerModel: 'gpt-4o' });
    expect(model.status).toBe(400);
    expect(model.body.error.message).toContain('no model "gpt-4o"');
    expect(await ctx.db.select().from(userLlmKeys)).toEqual([]);
  });

  it('updates models without re-entering the key, switches and removes keys', async () => {
    await put('anthropic', { apiKey: ANTHROPIC_KEY });
    await put('openai', { apiKey: OPENAI_KEY });
    const update = await put('anthropic', { fastModel: 'claude-sonnet-5-5' });
    expect(update.status).toBe(200);
    expect(update.body.data.key).toMatchObject({ fastModel: 'claude-sonnet-5-5', keyHint: '1234' });

    let keys = (await request(ctx.app).get('/api/llm-keys').set(bearer(token))).body.data.keys;
    expect(keys.map((k: { provider: string; active: boolean }) => [k.provider, k.active])).toEqual([
      ['anthropic', true],
      ['openai', false],
    ]);
    const act = await request(ctx.app).post('/api/llm-keys/openai/activate').set(bearer(token));
    keys = act.body.data.keys;
    expect(keys.find((k: { active: boolean }) => k.active).provider).toBe('openai');

    const del = await request(ctx.app).delete('/api/llm-keys/openai').set(bearer(token));
    expect(del.body.data.keys).toEqual([
      expect.objectContaining({ provider: 'anthropic', active: true }),
    ]);
  });

  it("keeps each user's keys to themselves", async () => {
    await put('anthropic', { apiKey: ANTHROPIC_KEY });
    const other = await registerUser(ctx.app);
    const res = await request(ctx.app).get('/api/llm-keys').set(bearer(other.token));
    expect(res.body.data.keys).toEqual([]);
  });
});

describe('bring your own key: agent runs', () => {
  it('refuses to run without a key and tells the user to add one', async () => {
    const res = await run('hello');
    expect(res.body.data.run).toMatchObject({
      status: 'failed',
      error: { code: 'LLM_KEY_REQUIRED' },
    });
    expect(res.body.data.run.message).toContain('Settings → AI provider');
    expect(sent).toEqual([]); // no provider was called
  });

  it("runs on the user's Claude key through LangChain", async () => {
    await put('anthropic', { apiKey: ANTHROPIC_KEY });
    sent.length = 0;
    const res = await run('hello');
    expect(res.body.data.run).toMatchObject({ status: 'completed', message: 'Hi there!' });

    const call = sent.find((s) => s.url.startsWith('https://api.anthropic.com/v1/messages'))!;
    // The Anthropic SDK (API version 2026-10-21) sends API keys as a bearer token.
    expect(call.headers.get('authorization')).toBe(`Bearer ${ANTHROPIC_KEY}`);
    expect(call.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(call.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      output_config: { effort: 'medium' },
      fallbacks: 'default',
    });
    // Current Claude models reject sampling parameters.
    expect(call.body).not.toHaveProperty('temperature');
    expect(String(call.body!.system)).toContain('JSON Schema');
  });

  it("runs on the user's OpenAI key after switching to it", async () => {
    await put('anthropic', { apiKey: ANTHROPIC_KEY });
    await put('openai', { apiKey: OPENAI_KEY });
    await request(ctx.app).post('/api/llm-keys/openai/activate').set(bearer(token));
    sent.length = 0;
    const res = await run('hello');
    expect(res.body.data.run).toMatchObject({ status: 'completed', message: 'Hi there!' });
    const call = sent.find((s) => s.url === 'https://api.openai.com/v1/responses')!;
    expect(call.headers.get('authorization')).toBe(`Bearer ${OPENAI_KEY}`);
    expect(call.body).toMatchObject({ model: 'gpt-5.6-sol' });
    // Reasoning models reject sampling parameters; LangChain must not send them.
    expect(call.body).not.toHaveProperty('temperature');
    expect(sent.some((s) => s.url.includes('anthropic'))).toBe(false);
  });
});
