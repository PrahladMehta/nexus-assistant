import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import {
  auditLogs,
  conversations,
  messages,
  outboxEvents,
  reminderLogs,
  scheduledJobs,
} from '../../src/db/schema/index.js';
import { OutboxRepository } from '../../src/modules/jobs/outbox.repository.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';

const ctx = createTestContext();
let token: string;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  ctx.clock.set('2026-02-10T04:30:00Z'); // 10:00 IST
  ({ token, userId } = await registerUser(ctx.app, { timezone: 'Asia/Kolkata' }));
});
afterAll(() => ctx.close());

const MIN = 60_000;
const post = (body: object) =>
  request(ctx.app).post('/api/reminders').set(bearer(token)).send(body);
const inMinutes = (m: number) => new Date(ctx.clock.now().getTime() + m * MIN).toISOString();

async function create(body: object) {
  const res = await post(body);
  expect(res.status).toBe(201);
  return res.body.data.reminder;
}

/** Processes every currently-due outbox event (what QStash would deliver). */
async function deliverDue() {
  const due = await ctx.db.select().from(outboxEvents);
  for (const e of due) {
    if (e.status !== 'completed' && e.status !== 'dead' && e.availableAt <= ctx.clock.now()) {
      await ctx.services.processor.process(e.id);
    }
  }
}

async function reminderMessages() {
  const [conv] = await ctx.db
    .select()
    .from(conversations)
    .where(and(eq(conversations.userId, userId), eq(conversations.kind, 'reminders')));
  if (!conv) return [];
  return (await ctx.db.select().from(messages).where(eq(messages.conversationId, conv.id))).map(
    (m) => m.content,
  );
}

describe('reminders API', () => {
  it('creates a reminder in the user time zone and schedules its delivery', async () => {
    const r = await create({
      title: 'Call mom',
      notes: 'About Sunday',
      dueAt: '2026-02-10T18:00:00+05:30',
    });
    expect(r).toMatchObject({
      title: 'Call mom',
      status: 'scheduled',
      dueAt: '2026-02-10T12:30:00.000Z',
      timezone: 'Asia/Kolkata',
      dueAtLocal: 'Tue 10 Feb 2026, 18:00 GMT+5:30',
      recurrence: null,
      channels: ['in_app'],
    });
    const [job] = await ctx.db.select().from(scheduledJobs);
    expect(job).toMatchObject({
      jobType: 'reminder.deliver',
      dedupeKey: `reminder:${r.id}`,
      status: 'scheduled',
    });
    expect(job!.runAt.toISOString()).toBe('2026-02-10T12:30:00.000Z');

    const got = await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(token));
    expect(got.body.data.reminder.logs).toEqual([expect.objectContaining({ event: 'created' })]);
  });

  it('validates time and rules', async () => {
    expect((await post({ title: 'x', dueAt: '2026-02-10T09:00:00+05:30' })).status).toBe(400); // past
    expect((await post({ title: 'x', dueAt: '2026-02-10 18:00' })).status).toBe(400); // no offset
    expect((await post({ title: 'x', dueAt: '2035-01-01T00:00:00Z' })).status).toBe(400); // > 5 years
    expect(
      (
        await post({
          title: 'x',
          dueAt: inMinutes(60),
          recurrence: { freq: 'daily', byWeekday: [1] },
        })
      ).status,
    ).toBe(400);
    expect((await post({ title: 'x', dueAt: inMinutes(60), channels: ['sms'] })).status).toBe(400);
  });

  it('delivers once at the due time into the Reminders conversation', async () => {
    const r = await create({ title: 'Stand up', dueAt: inMinutes(30) });
    await deliverDue();
    expect(await reminderMessages()).toEqual([]);

    ctx.clock.advance(30 * MIN);
    await deliverDue();
    expect(await reminderMessages()).toEqual(['⏰ Reminder: Stand up']);
    const got = (await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(token))).body.data
      .reminder;
    expect(got).toMatchObject({ status: 'delivered', occurrenceCount: 1 });
    expect(got.logs.map((l: { event: string }) => l.event)).toEqual(['delivered', 'created']);
  });

  it('never delivers the same occurrence twice, even with duplicate deliveries', async () => {
    const r = await create({ title: 'Pay rent', dueAt: inMinutes(5) });
    ctx.clock.advance(5 * MIN);
    // Two concurrent deliveries of the same occurrence (e.g. a QStash retry + reconciliation).
    const results = await Promise.all([
      ctx.services.reminders.deliverDue(r.id),
      ctx.services.reminders.deliverDue(r.id),
    ]);
    expect(results.filter((x) => x.delivered)).toHaveLength(1);
    await deliverDue();
    expect(await reminderMessages()).toEqual(['⏰ Reminder: Pay rent']);
    const delivered = await ctx.db
      .select()
      .from(reminderLogs)
      .where(and(eq(reminderLogs.reminderId, r.id), eq(reminderLogs.event, 'delivered')));
    expect(delivered).toHaveLength(1);
  });

  it('a cancelled reminder is never delivered, even if its delivery is already queued', async () => {
    const r = await create({ title: 'Gym', dueAt: inMinutes(10) });
    const cancelled = await request(ctx.app).delete(`/api/reminders/${r.id}`).set(bearer(token));
    expect(cancelled.body.data.reminder.status).toBe('cancelled');
    expect(
      (await request(ctx.app).delete(`/api/reminders/${r.id}`).set(bearer(token))).status,
    ).toBe(409);

    ctx.clock.advance(10 * MIN);
    await deliverDue();
    expect(await reminderMessages()).toEqual([]);
    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'reminder.cancelled'));
    expect(audit).toMatchObject({ resourceId: r.id, actorType: 'user' });
  });

  it('rescheduling makes the old delivery stale and fires at the new time', async () => {
    const r = await create({ title: 'Dentist', dueAt: inMinutes(10) });
    ctx.clock.advance(1_000);
    const res = await request(ctx.app)
      .patch(`/api/reminders/${r.id}`)
      .set(bearer(token))
      .send({ dueAt: inMinutes(60), title: 'Dentist (moved)' });
    expect(res.body.data.reminder).toMatchObject({
      title: 'Dentist (moved)',
      dueAt: inMinutes(60),
    });

    ctx.clock.advance(10 * MIN);
    await deliverDue();
    expect(await reminderMessages()).toEqual([]);

    ctx.clock.advance(50 * MIN);
    await deliverDue();
    expect(await reminderMessages()).toEqual(['⏰ Reminder: Dentist (moved)']);
    const logs = (await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(token))).body.data
      .reminder.logs;
    expect(logs.map((l: { event: string }) => l.event)).toEqual([
      'delivered',
      'rescheduled',
      'created',
    ]);
  });

  it('recurring reminders deliver each occurrence and stop after count', async () => {
    const r = await create({
      title: 'Water plants',
      dueAt: '2026-02-10T19:00:00+05:30',
      recurrence: { freq: 'daily', count: 2 },
    });
    expect(r.repeats).toBe('every day (2 times)');
    ctx.clock.set('2026-02-10T13:30:00Z');
    await deliverDue();
    let current = (await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(token))).body
      .data.reminder;
    expect(current).toMatchObject({
      status: 'scheduled',
      occurrenceCount: 1,
      dueAt: '2026-02-11T13:30:00.000Z',
    });

    ctx.clock.set('2026-02-11T13:30:00Z');
    await deliverDue();
    current = (await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(token))).body.data
      .reminder;
    expect(current).toMatchObject({ status: 'completed', occurrenceCount: 2 });
    expect(await reminderMessages()).toEqual([
      '⏰ Reminder: Water plants',
      '⏰ Reminder: Water plants',
    ]);

    ctx.clock.set('2026-02-12T13:30:00Z');
    await deliverDue();
    expect(await reminderMessages()).toHaveLength(2);
  });

  it('after downtime, delivers the missed occurrence once and skips ahead', async () => {
    const r = await create({
      title: 'Standup',
      dueAt: inMinutes(60),
      recurrence: { freq: 'daily' },
    });
    ctx.clock.advance(60 * MIN + 3 * 24 * 60 * MIN); // offline for 3 days
    await deliverDue();
    expect(await reminderMessages()).toEqual(['⏰ Reminder: Standup']);
    const current = (await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(token))).body
      .data.reminder;
    expect(new Date(current.dueAt).getTime()).toBeGreaterThan(ctx.clock.now().getTime());
  });

  it('reconciliation re-delivers a reminder whose delivery message was lost', async () => {
    await create({ title: 'Lost delivery', dueAt: inMinutes(5) });
    await ctx.db.delete(outboxEvents);
    ctx.clock.advance(15 * MIN);
    const report = await ctx.services.reconciler.run();
    expect(report.overdueJobsRequeued).toBe(1);
    await deliverDue();
    expect(await reminderMessages()).toEqual(['⏰ Reminder: Lost delivery']);
  });

  it('lists upcoming reminders soonest first and filters by period', async () => {
    await create({ title: 'Later', dueAt: '2026-02-20T09:00:00+05:30' });
    await create({ title: 'Today', dueAt: '2026-02-10T20:00:00+05:30' });
    const cancelled = await create({ title: 'Cancelled', dueAt: '2026-02-10T21:00:00+05:30' });
    await request(ctx.app).delete(`/api/reminders/${cancelled.id}`).set(bearer(token));

    const list = await request(ctx.app).get('/api/reminders').set(bearer(token));
    expect(list.body.data.map((r: { title: string }) => r.title)).toEqual(['Today', 'Later']);
    const today = await request(ctx.app).get('/api/reminders?period=today').set(bearer(token));
    expect(today.body.data.map((r: { title: string }) => r.title)).toEqual(['Today']);
    const all = await request(ctx.app).get('/api/reminders?status=all&limit=2').set(bearer(token));
    expect(all.body.data).toHaveLength(2);
    expect(all.body.meta.pagination.nextCursor).toBeTruthy();
  });

  it('cannot update finished reminders and isolates users', async () => {
    const r = await create({ title: 'Mine', dueAt: inMinutes(5) });
    const other = await registerUser(ctx.app);
    expect(
      (await request(ctx.app).get(`/api/reminders/${r.id}`).set(bearer(other.token))).status,
    ).toBe(404);
    expect(
      (await request(ctx.app).delete(`/api/reminders/${r.id}`).set(bearer(other.token))).status,
    ).toBe(404);

    ctx.clock.advance(5 * MIN);
    await deliverDue();
    const res = await request(ctx.app)
      .patch(`/api/reminders/${r.id}`)
      .set(bearer(token))
      .send({ title: 'x' });
    expect(res.status).toBe(409);
  });

  it('deliverNow sends immediately and the scheduled delivery becomes a no-op', async () => {
    const r = await create({ title: 'Now please', dueAt: inMinutes(120) });
    const delivered = await ctx.services.reminders.deliverNow(userId, r.id);
    expect(delivered.status).toBe('delivered');
    ctx.clock.advance(120 * MIN);
    await deliverDue();
    expect(await reminderMessages()).toEqual(['⏰ Reminder: Now please']);
    const event = (await ctx.db.select().from(outboxEvents))[0]!;
    expect(await new OutboxRepository(ctx.db).findById(event.id)).toMatchObject({
      status: 'completed',
    });
  });

  it('is idempotent with an Idempotency-Key', async () => {
    const body = { title: 'Once', dueAt: inMinutes(30) };
    const a = await request(ctx.app)
      .post('/api/reminders')
      .set(bearer(token))
      .set('Idempotency-Key', 'reminder-key-1')
      .send(body);
    const b = await request(ctx.app)
      .post('/api/reminders')
      .set(bearer(token))
      .set('Idempotency-Key', 'reminder-key-1')
      .send(body);
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.data.reminder.id).toBe(a.body.data.reminder.id);
    expect(await ctx.db.select().from(scheduledJobs)).toHaveLength(1);
  });
});
