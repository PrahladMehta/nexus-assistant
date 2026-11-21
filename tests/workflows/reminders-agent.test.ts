import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { conversations, messages, outboxEvents, reminders } from '../../src/db/schema/index.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';
import { answer, plan, scriptedLlm } from '../helpers/agent.js';

const { provider, llm } = scriptedLlm();
const ctx = createTestContext(undefined, { llm });
let token: string;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  provider.reset();
  ctx.clock.set('2026-02-10T04:30:00Z'); // Tue 10:00 IST
  ({ token, userId } = await registerUser(ctx.app, { timezone: 'Asia/Kolkata' }));
});
afterAll(() => ctx.close());

const run = (message: string) =>
  request(ctx.app).post('/api/agent/run').set(bearer(token)).send({ message });

async function processDue() {
  for (const e of await ctx.db.select().from(outboxEvents)) {
    if (e.availableAt <= ctx.clock.now()) await ctx.services.processor.process(e.id);
  }
}

describe('workflow 5: create a reminder', () => {
  it('creates it automatically when the time is explicit, then delivers it', async () => {
    provider.enqueue(
      plan.execute([
        {
          id: 's1',
          tool: 'reminders.create',
          args: { title: 'Call mom', dueAt: '2026-02-11T18:00:00+05:30' },
        },
      ]),
      answer("I'll remind you to call mom tomorrow at 6 pm.", ['s1@1']),
    );
    const res = await run('remind me to call mom tomorrow at 6pm');
    expect(res.body.data.run).toMatchObject({
      status: 'completed',
      steps: [{ tool: 'reminders.create', status: 'succeeded' }],
    });

    // The planner was told the user's local time, so "tomorrow 6pm" can be resolved correctly.
    expect(provider.requests[0]!.messages[0]!.content).toContain(
      'Tuesday, 10 February 2026, 10:00',
    );

    const [row] = await ctx.db.select().from(reminders).where(eq(reminders.userId, userId));
    expect(row).toMatchObject({
      title: 'Call mom',
      status: 'scheduled',
      createdByRunId: res.body.data.run.id,
    });
    expect(row!.dueAt.toISOString()).toBe('2026-02-11T12:30:00.000Z');

    ctx.clock.set('2026-02-11T12:30:00Z');
    await processDue();
    const [conv] = await ctx.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.userId, userId), eq(conversations.kind, 'reminders')));
    const delivered = await ctx.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conv!.id));
    expect(delivered.map((m) => m.content)).toEqual(['⏰ Reminder: Call mom']);
  });

  it('asks for confirmation when the time had to be guessed', async () => {
    provider.enqueue(
      plan.execute([
        {
          id: 's1',
          tool: 'reminders.create',
          args: {
            title: 'Check the oven',
            dueAt: '2026-02-10T19:00:00+05:30',
            timeWasInferred: true,
          },
        },
      ]),
    );
    const res = await run('remind me to check the oven this evening');
    expect(res.body.data.run.status).toBe('awaiting_approval');
    expect(res.body.data.run.pendingApprovals[0]).toMatchObject({
      kind: 'confirmation',
      actionSummary: 'Remind you "Check the oven" at 2026-02-10T19:00:00+05:30',
    });
    expect(await ctx.db.select().from(reminders)).toHaveLength(0);
  });

  it('asks a question instead of guessing when no time is given', async () => {
    provider.enqueue(plan.clarify('Sure — when should I remind you?'));
    const res = await run('remind me to buy milk');
    expect(res.body.data.run).toMatchObject({
      status: 'completed',
      message: 'Sure — when should I remind you?',
    });
    expect(await ctx.db.select().from(reminders)).toHaveLength(0);
  });

  it('cancelling through the agent requires confirmation', async () => {
    const { reminder } = await ctx.services.reminders.create(
      userId,
      {
        title: 'Gym',
        dueAt: '2026-02-12T07:00:00+05:30',
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [4] },
      },
      {},
    );
    provider.enqueue(
      plan.execute([{ id: 's1', tool: 'reminders.cancel', args: { id: reminder.id } }]),
    );
    const res = await run('cancel my gym reminder');
    const approval = res.body.data.run.pendingApprovals[0];
    expect(approval.actionSummary).toBe(
      'Cancel reminder "Gym" (every week on Thu, next Thu 12 Feb 2026, 07:00 GMT+5:30)',
    );

    provider.enqueue(answer('Cancelled your gym reminder.', ['s1@1']));
    await request(ctx.app)
      .post(`/api/approvals/${approval.id}/approve`)
      .set(bearer(token))
      .send({});
    expect((await ctx.services.reminders.get(userId, reminder.id)).status).toBe('cancelled');
  });
});
