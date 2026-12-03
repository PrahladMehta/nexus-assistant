import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';
import { answer, plan, scriptedLlm } from '../helpers/agent.js';

const { provider, llm } = scriptedLlm();
const ctx = createTestContext(undefined, { llm });

let token: string;
beforeEach(async () => {
  await ctx.reset();
  provider.reset();
  ctx.clock.set('2026-02-10T06:00:00Z');
  ({ token } = await registerUser(ctx.app, { timezone: 'Asia/Kolkata' }));
});
afterAll(() => ctx.close());

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

async function stream(
  message: string,
): Promise<{ status: number; type: string; events: SseEvent[] }> {
  const res = await request(ctx.app)
    .post('/api/agent/run/stream')
    .set(bearer(token))
    .send({ message })
    .buffer(true)
    .parse((r, cb) => {
      let text = '';
      r.on('data', (c: Buffer) => (text += c.toString('utf8')));
      r.on('end', () => cb(null, text));
    });
  const events = String(res.body)
    .split('\n\n')
    .filter((block) => block.startsWith('event:'))
    .map((block) => {
      const [eventLine, dataLine] = block.split('\n');
      return {
        event: eventLine!.slice('event: '.length),
        data: JSON.parse(dataLine!.slice('data: '.length)) as Record<string, unknown>,
      };
    });
  return { status: res.status, type: String(res.headers['content-type']), events };
}

const deltas = (events: SseEvent[]) =>
  events.filter((e) => e.event === 'delta').map((e) => e.data.text as string);

/** Streamed text after the last reset, as a client would show it. */
const shownText = (events: SseEvent[]) => {
  let text = '';
  for (const e of events) {
    if (e.event === 'delta') text += e.data.text as string;
    if (e.event === 'reset') text = '';
  }
  return text;
};

describe('POST /api/agent/run/stream', () => {
  it('streams a direct answer token by token, then the final run', async () => {
    const reply = 'Hello! I can track expenses, reminders and more. "Quotes" and\nnew lines work.';
    provider.enqueue(plan.respond(reply));
    const { status, type, events } = await stream('hi');

    expect(status).toBe(200);
    expect(type).toMatch(/text\/event-stream/);
    expect(events[0]).toMatchObject({ event: 'run', data: { run: { status: 'queued' } } });
    expect(deltas(events).length).toBeGreaterThan(3); // arrived in pieces
    expect(shownText(events)).toBe(reply);
    expect(events.at(-1)).toMatchObject({
      event: 'done',
      data: { run: { status: 'completed', message: reply } },
    });
  });

  it('streams step progress and the composed answer, never the planner text of a tool plan', async () => {
    provider.enqueue(
      {
        json: {
          intent: 'log_expense',
          action: 'execute',
          message: 'PLANNER PREAMBLE',
          steps: [
            {
              id: 's1',
              tool: 'expenses.add',
              purpose: 'Record the lunch expense',
              args: { amount: 450, category: 'food', description: 'Lunch' },
              dependsOn: [],
            },
          ],
        },
      },
      answer('Added ₹450 for lunch under Food.', ['s1@1']),
    );
    const { events } = await stream('I spent 450 on lunch');

    const steps = events.filter((e) => e.event === 'step').map((e) => e.data);
    expect(steps).toEqual([
      { key: 's1', tool: 'expenses.add', purpose: 'Record the lunch expense', status: 'running' },
      { key: 's1', tool: 'expenses.add', purpose: 'Record the lunch expense', status: 'succeeded' },
    ]);
    expect(deltas(events).join('')).not.toContain('PLANNER PREAMBLE');
    expect(shownText(events)).toBe('Added ₹450 for lunch under Food.');
    expect(events.at(-1)!.data.run).toMatchObject({
      status: 'completed',
      message: 'Added ₹450 for lunch under Food.',
    });
  });

  it('tells the client to discard a reply that fails the grounding check', async () => {
    provider.enqueue(
      plan.execute([{ id: 's1', tool: 'system.time', args: {} }]),
      answer('I also emailed your boss.', ['s9@1']), // claims a step that never ran
      answer('It is 11:30 in Kolkata.', ['s1@1']),
    );
    const { events } = await stream('what time is it?');

    const order = events.map((e) => e.event);
    expect(order).toContain('reset');
    expect(order.indexOf('reset')).toBeGreaterThan(order.indexOf('delta'));
    expect(shownText(events)).toBe('It is 11:30 in Kolkata.');
    expect(events.at(-1)!.data.run).toMatchObject({ message: 'It is 11:30 in Kolkata.' });
  });

  it('reports invalid requests as ordinary JSON errors', async () => {
    const res = await request(ctx.app)
      .post('/api/agent/run/stream')
      .set(bearer(token))
      .send({ message: '' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/json/);
  });
});
