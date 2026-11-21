import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, expenses } from '../../src/db/schema/index.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';
import { answer, plan, scriptedLlm } from '../helpers/agent.js';

const { provider, llm } = scriptedLlm();
const ctx = createTestContext(undefined, { llm });

let token: string;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  provider.reset();
  ctx.clock.set('2026-02-10T06:00:00Z');
  ({ token, userId } = await registerUser(ctx.app, { timezone: 'Asia/Kolkata' }));
});
afterAll(() => ctx.close());

const run = (message: string) =>
  request(ctx.app).post('/api/agent/run').set(bearer(token)).send({ message });

describe('workflow 1: add an expense', () => {
  it('records the expense through the agent, verified and idempotent', async () => {
    provider.enqueue(
      plan.execute([
        {
          id: 's1',
          tool: 'expenses.add',
          args: {
            amount: 450,
            category: 'food',
            description: 'Lunch',
            merchant: 'Cafe Coffee Day',
          },
        },
      ]),
      answer('Added ₹450 for lunch at Cafe Coffee Day under Food.', ['s1@1']),
    );
    const res = await run('I spent 450 on lunch at Cafe Coffee Day');
    expect(res.body.data.run).toMatchObject({
      status: 'completed',
      message: 'Added ₹450 for lunch at Cafe Coffee Day under Food.',
      steps: [{ tool: 'expenses.add', status: 'succeeded' }],
    });

    const rows = await ctx.db.select().from(expenses).where(eq(expenses.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      amount: '450.00',
      currency: 'INR',
      source: 'agent',
      agentRunId: res.body.data.run.id,
      spentOn: '2026-02-10',
    });
    expect(rows[0]!.idempotencyKey).toMatch(/^agent:[0-9a-f]{64}$/);

    // The same step executed again (e.g. a retry after a crash) does not duplicate the expense.
    const { expense, created } = await ctx.services.expenses.create(
      userId,
      { amount: 450, description: 'Lunch' },
      { source: 'agent', idempotencyKey: rows[0]!.idempotencyKey },
    );
    expect(created).toBe(false);
    expect(expense.id).toBe(rows[0]!.id);

    const listed = await request(ctx.app).get('/api/expenses').set(bearer(token));
    expect(listed.body.data).toHaveLength(1);
  });

  it('turns a bad category into a clear failure the planner can recover from', async () => {
    provider.enqueue(
      plan.execute([
        {
          id: 's1',
          tool: 'expenses.add',
          args: { amount: 30, category: 'pets', description: 'Treats' },
        },
      ]),
      plan.execute([
        {
          id: 's1',
          tool: 'expenses.add',
          args: { amount: 30, category: 'other', description: 'Treats' },
        },
      ]),
      answer('Added ₹30 for treats under Other.', ['s1@2']),
    );
    const res = await run('spent 30 on dog treats');
    expect(res.body.data.run.status).toBe('completed');
    const failed = res.body.data.run.steps.find((s: { round: number }) => s.round === 1);
    expect(failed.error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(failed.error.message).toMatch(/Unknown category "pets".*groceries/);
    expect(await ctx.db.select().from(expenses)).toHaveLength(1);
  });
});

describe('workflow 2: show expenses this month', () => {
  it('summarises the current month in the user time zone', async () => {
    await ctx.services.expenses.create(
      userId,
      { amount: 1200, category: 'groceries', description: 'BigBasket', date: '2026-02-03' },
      { source: 'api' },
    );
    await ctx.services.expenses.create(
      userId,
      { amount: 300, category: 'transport', description: 'Metro card', date: '2026-02-08' },
      { source: 'api' },
    );
    await ctx.services.expenses.create(
      userId,
      { amount: 9000, category: 'rent', description: 'January rent', date: '2026-01-05' },
      { source: 'api' },
    );

    provider.enqueue(
      plan.execute([
        { id: 's1', tool: 'expenses.summary', args: { period: 'this_month' } },
        { id: 's2', tool: 'expenses.list', args: { period: 'this_month' } },
      ]),
      answer('This month you spent ₹1,500: ₹1,200 on groceries and ₹300 on transport.', [
        's1@1',
        's2@1',
      ]),
    );
    const res = await run('show my expenses this month');
    expect(res.body.data.run.status).toBe('completed');

    const trace = await request(ctx.app)
      .get(`/api/agent/runs/${res.body.data.run.id}/trace`)
      .set(bearer(token));
    const summary = trace.body.data.trace.steps.find(
      (s: { key: string; kind: string }) => s.key === 's1' && s.kind === 'tool',
    );
    expect(summary.output).toMatchObject({
      from: '2026-02-01',
      to: '2026-02-28',
      currencies: [
        {
          currency: 'INR',
          total: '1500.00',
          count: 2,
          byCategory: [
            { slug: 'groceries', total: '1200.00', sharePercent: 80 },
            { slug: 'transport', total: '300.00', sharePercent: 20 },
          ],
        },
      ],
    });
    const list = trace.body.data.trace.steps.find(
      (s: { key: string; kind: string }) => s.key === 's2' && s.kind === 'tool',
    );
    expect(list.output).toMatchObject({ count: 2, hasMore: false });

    // The composer only saw real numbers from the tools.
    const composerPrompt = provider.requests.at(-1)!.messages.at(-1)!.content;
    expect(composerPrompt).toContain('"total":"1500.00"');
  });
});

describe('deleting an expense through the agent', () => {
  it('asks for confirmation with a readable summary, then deletes and audits as the agent', async () => {
    const { expense } = await ctx.services.expenses.create(
      userId,
      { amount: 450, category: 'food', description: 'Lunch', date: '2026-02-09' },
      { source: 'api' },
    );
    provider.enqueue(
      plan.execute([{ id: 's1', tool: 'expenses.delete', args: { id: expense.id } }]),
    );
    const res = await run("delete yesterday's lunch expense");
    expect(res.body.data.run.status).toBe('awaiting_approval');
    const approval = res.body.data.run.pendingApprovals[0];
    expect(approval).toMatchObject({ kind: 'confirmation', toolName: 'expenses.delete' });
    expect(approval.actionSummary).toBe(
      'Delete expense: ₹450.00 · Lunch (Food & dining) on 2026-02-09',
    );

    provider.enqueue(answer('Deleted the ₹450 lunch expense.', ['s1@1']));
    const approved = await request(ctx.app)
      .post(`/api/approvals/${approval.id}/approve`)
      .set(bearer(token))
      .send({});
    expect(approved.body.data.run.status).toBe('completed');
    expect(
      (await request(ctx.app).get(`/api/expenses/${expense.id}`).set(bearer(token))).status,
    ).toBe(404);

    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'expense.deleted'));
    expect(audit).toMatchObject({
      actorType: 'agent',
      actorId: res.body.data.run.id,
      runId: res.body.data.run.id,
    });
  });

  it("cannot touch another user's expense", async () => {
    const other = await registerUser(ctx.app);
    const { expense } = await ctx.services.expenses.create(
      other.userId,
      { amount: 10, description: 'theirs' },
      { source: 'api' },
    );
    provider.enqueue(
      plan.execute([{ id: 's1', tool: 'expenses.update', args: { id: expense.id, amount: 1 } }]),
      plan.respond('I could not find that expense.'),
    );
    const res = await run('change that expense to 1');
    expect(res.body.data.run.steps[0]).toMatchObject({
      status: 'failed',
      error: { code: 'NOT_FOUND' },
    });
    expect((await ctx.services.expenses.get(other.userId, expense.id)).amount).toBe('10.00');
  });
});
