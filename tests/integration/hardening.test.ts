import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node';
import { LangfuseExporter } from '../../src/core/observability/langfuse.js';
import { withObs } from '../../src/core/observability/context.js';
import { createLogger } from '../../src/core/logging/logger.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';
import { answer, plan, scriptedLlm } from '../helpers/agent.js';

const spans = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
beforeAll(() => {
  provider.register();
});

const { provider: llmProvider, llm } = scriptedLlm();
const ctx = createTestContext(undefined, { llm });
let token: string;
beforeEach(async () => {
  await ctx.reset();
  llmProvider.reset();
  ({ token } = await registerUser(ctx.app));
  spans.reset(); // only spans from the test itself
});
afterAll(async () => {
  await ctx.close();
  await provider.shutdown();
  trace.disable();
});

describe('tracing', () => {
  it('records request → run → tool → LLM spans with correlation ids and no content', async () => {
    llmProvider.enqueue(
      plan.execute([{ id: 's1', tool: 'system.time', args: { timezone: 'Asia/Tokyo' } }]),
      answer('It is evening in Tokyo.', ['s1@1']),
    );
    const res = await request(ctx.app)
      .post('/api/agent/run')
      .set(bearer(token))
      .set('X-Request-Id', 'trace-test-request-1')
      .send({ message: 'my secret plan: what time is it in Tokyo?' });
    expect(res.status).toBe(200);
    const runId = res.body.data.run.id;

    const finished = spans.getFinishedSpans();
    const names = finished.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'HTTP POST /api/agent/run',
        'agent.drive',
        'tool.system.time',
        'llm.generate',
      ]),
    );

    const drive = finished.find((s) => s.name === 'agent.drive')!;
    expect(drive.attributes).toMatchObject({
      'jarvis.run_id': runId,
      'jarvis.request_id': 'trace-test-request-1',
      'agent.status': 'completed',
    });
    const llmSpans = finished.filter((s) => s.name === 'llm.generate');
    expect(llmSpans[0]!.attributes).toMatchObject({
      'llm.provider': 'scripted',
      'llm.role': 'planner',
      'jarvis.run_id': runId,
    });
    expect(llmSpans[0]!.attributes['llm.input_tokens']).toBeGreaterThan(0);
    // Same trace for the whole request.
    expect(
      new Set(finished.filter((s) => names.includes(s.name)).map((s) => s.spanContext().traceId))
        .size,
    ).toBe(1);
    // No user content in span attributes.
    expect(JSON.stringify(finished.map((s) => s.attributes))).not.toContain('secret plan');
  });
});

describe('Langfuse export', () => {
  it('exports only metadata with a pseudonymous user id', async () => {
    const sent: { batch: { type: string; body: Record<string, unknown> }[] }[] = [];
    const exporter = new LangfuseExporter(
      {
        baseUrl: 'https://langfuse.test',
        publicKey: 'pk',
        secretKey: 'sk',
        fetchFn: (async (_url: string, init: RequestInit) => {
          sent.push(JSON.parse(String(init.body)));
          return new Response('{}', { status: 207 });
        }) as typeof fetch,
      },
      createLogger({ level: 'silent' }),
    );
    withObs({ runId: 'run-1', userId: 'user-123', requestId: 'req-1' }, () => {
      exporter.llmCall({
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        modelRole: 'planner',
        structured: true,
        attempt: 1,
        latencyMs: 1200,
        usage: { inputTokens: 900, outputTokens: 120 },
        finishReason: 'stop',
        error: null,
      });
    });
    await exporter.flush();
    const [{ batch }] = sent as [{ batch: { type: string; body: Record<string, unknown> }[] }];
    expect(batch.map((e) => e.type)).toEqual(['trace-create', 'generation-create']);
    expect(batch[0]!.body).toMatchObject({ id: 'run-1', name: 'agent.run' });
    expect(batch[0]!.body.userId).toMatch(/^[0-9a-f]{24}$/);
    expect(JSON.stringify(batch)).not.toContain('user-123');
    expect(batch[1]!.body).toMatchObject({
      traceId: 'run-1',
      model: 'gemini-2.5-pro',
      usage: { input: 900, output: 120, unit: 'TOKENS' },
      level: 'DEFAULT',
    });
    expect(Object.keys(batch[1]!.body)).not.toContain('input');
    expect(Object.keys(batch[1]!.body)).not.toContain('output');
  });
});

describe('authorization coverage', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  // Every endpoint except health, register, login and the signed webhook needs a session.
  const protectedEndpoints: [string, string][] = [
    ['post', '/api/auth/logout'],
    ['get', '/api/auth/me'],
    ['post', '/api/auth/change-password'],
    ['get', '/api/users/me'],
    ['patch', '/api/users/me'],
    ['get', '/api/settings'],
    ['patch', '/api/settings'],
    ['post', '/api/conversations'],
    ['get', '/api/conversations'],
    ['get', `/api/conversations/${id}`],
    ['get', `/api/conversations/${id}/messages`],
    ['post', '/api/agent/run'],
    ['get', `/api/agent/runs/${id}`],
    ['get', `/api/agent/runs/${id}/trace`],
    ['post', `/api/agent/runs/${id}/cancel`],
    ['post', `/api/agent/runs/${id}/retry`],
    ['get', '/api/approvals'],
    ['post', `/api/approvals/${id}/approve`],
    ['post', `/api/approvals/${id}/reject`],
    ['post', '/api/expenses'],
    ['get', '/api/expenses'],
    ['get', '/api/expenses/summary'],
    ['get', '/api/expenses/export'],
    ['get', '/api/expenses/categories'],
    ['post', '/api/expenses/categories'],
    ['get', `/api/expenses/${id}`],
    ['patch', `/api/expenses/${id}`],
    ['delete', `/api/expenses/${id}`],
    ['post', '/api/reminders'],
    ['get', '/api/reminders'],
    ['get', `/api/reminders/${id}`],
    ['patch', `/api/reminders/${id}`],
    ['delete', `/api/reminders/${id}`],
    ['get', '/api/integrations'],
    ['get', '/api/integrations/notion/connect'],
    ['get', '/api/integrations/notion/callback'],
    ['patch', '/api/integrations/notion'],
    ['delete', '/api/integrations/notion'],
    ['get', '/api/memories'],
    ['post', '/api/memories'],
    ['patch', `/api/memories/${id}`],
    ['delete', `/api/memories/${id}`],
    ['get', '/api/digest/preview'],
  ];

  it.each(protectedEndpoints)('%s %s requires authentication', async (method, path) => {
    const res = await (request(ctx.app) as unknown as Record<string, (p: string) => request.Test>)[
      method
    ]!(path).send({});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('marks API responses as not cacheable', async () => {
    const res = await request(ctx.app).get('/api/settings').set(bearer(token));
    expect(res.headers['cache-control']).toBe('no-store');
    const err = await request(ctx.app).get('/api/settings');
    expect(err.headers['cache-control']).toBe('no-store');
  });
});
