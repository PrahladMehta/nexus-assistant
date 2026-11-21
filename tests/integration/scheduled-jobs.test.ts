import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { outboxEvents, scheduledJobs, workflowRuns } from '../../src/db/schema/index.js';
import { OutboxRepository } from '../../src/modules/jobs/outbox.repository.js';
import { createTestContext } from '../helpers/test-app.js';

const ctx = createTestContext();
const { services } = ctx;
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const DAY = 24 * 3600_000;
const runs: string[] = [];
let failJob = 0;
services.registry.registerJobType({
  jobType: 'test.recurring',
  payload: z.object({ label: z.string() }),
  run: async ({ label }, { now }) => {
    runs.push(label);
    return { output: { label }, nextRunAt: new Date(now.getTime() + DAY) };
  },
});
services.registry.registerJobType({
  jobType: 'test.failing',
  payload: z.object({}),
  run: async () => {
    if (failJob > 0) {
      failJob -= 1;
      throw new Error('job blew up');
    }
    return { output: { ok: true } };
  },
});
beforeEach(() => {
  runs.length = 0;
  failJob = 0;
});

async function schedule(
  jobType: string,
  payload: Record<string, unknown>,
  runAt: Date,
  dedupeKey: string,
) {
  const { job, events } = await ctx.db.transaction((tx) =>
    services.scheduledJobs.schedule(tx, { userId: null, jobType, payload, runAt, dedupeKey }),
  );
  await services.outbox.flush(events);
  return { job, event: events[0]! };
}

const jobRow = async (key: string) => (await services.scheduledJobs.findByDedupeKey(key))!;
const inMinutes = (m: number) => new Date(ctx.clock.now().getTime() + m * 60_000);

describe('scheduled jobs', () => {
  it('delivers at run_at (not before) and records a workflow run', async () => {
    const { job, event } = await schedule(
      'system.ping',
      { note: 'later' },
      inMinutes(10),
      'ping:1',
    );
    expect(event.availableAt.toISOString()).toBe(job.runAt.toISOString());

    expect(await services.processor.process(event.id)).toMatchObject({ status: 'not_due' });
    ctx.clock.advance(10 * 60_000);
    expect(await services.processor.process(event.id)).toEqual({ status: 'completed' });

    expect(await jobRow('ping:1')).toMatchObject({ status: 'completed', attempts: 1, version: 1 });
    const [run] = await ctx.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.scheduledJobId, job.id));
    expect(run).toMatchObject({
      status: 'completed',
      trigger: 'schedule',
      output: { pong: true, note: 'later' },
    });
  });

  it('ignores a stale delivery after rescheduling; the new version runs', async () => {
    const first = await schedule('system.ping', {}, inMinutes(5), 'ping:resched');
    const second = await schedule('system.ping', {}, inMinutes(30), 'ping:resched');
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.version).toBe(2);

    ctx.clock.advance(5 * 60_000);
    expect(await services.processor.process(first.event.id)).toEqual({ status: 'completed' });
    expect(await jobRow('ping:resched')).toMatchObject({ status: 'scheduled', attempts: 0 });

    ctx.clock.advance(25 * 60_000);
    await services.processor.process(second.event.id);
    expect(await jobRow('ping:resched')).toMatchObject({ status: 'completed', version: 2 });
  });

  it('a cancelled job never runs even if its delivery arrives', async () => {
    const { event } = await schedule('system.ping', {}, inMinutes(1), 'ping:cancel');
    const cancelled = await ctx.db.transaction((tx) =>
      services.scheduledJobs.cancel(tx, 'ping:cancel'),
    );
    expect(cancelled).toMatchObject({ status: 'cancelled', version: 2 });
    expect(
      await ctx.db.transaction((tx) => services.scheduledJobs.cancel(tx, 'ping:cancel')),
    ).toBeNull();

    ctx.clock.advance(60_000);
    await services.processor.process(event.id);
    expect((await jobRow('ping:cancel')).status).toBe('cancelled');
    expect(await ctx.db.select().from(workflowRuns)).toHaveLength(0);
  });

  it('recurring jobs reschedule themselves under the same key', async () => {
    const { event } = await schedule(
      'test.recurring',
      { label: 'daily' },
      inMinutes(0),
      'recurring:1',
    );
    await services.processor.process(event.id);
    expect(runs).toEqual(['daily']);

    const job = await jobRow('recurring:1');
    expect(job).toMatchObject({ status: 'scheduled', version: 2 });
    expect(job.runAt.getTime()).toBe(ctx.clock.now().getTime() + DAY);

    const next = await new OutboxRepository(ctx.db).findByIdempotencyKey(`sj:${job.id}:v2`);
    expect(next).toMatchObject({ status: 'dispatched' });
    ctx.clock.advance(DAY);
    await services.processor.process(next!.id);
    expect(runs).toEqual(['daily', 'daily']);
  });

  it('failed runs are retried through the outbox and recorded', async () => {
    failJob = 1;
    const { event } = await schedule('test.failing', {}, inMinutes(0), 'failing:1');
    expect(await services.processor.process(event.id)).toMatchObject({ status: 'retry_scheduled' });
    expect(await jobRow('failing:1')).toMatchObject({
      status: 'failed',
      lastError: { message: 'job blew up' },
    });

    ctx.clock.advance(60_000);
    expect(await services.processor.process(event.id)).toEqual({ status: 'completed' });
    expect(await jobRow('failing:1')).toMatchObject({ status: 'completed', attempts: 2 });
    const statuses = (await ctx.db.select().from(workflowRuns)).map((r) => r.status).sort();
    expect(statuses).toEqual(['completed', 'failed']);
  });

  it('reconciliation re-enqueues an overdue job whose delivery event was lost', async () => {
    const { event } = await schedule('system.ping', {}, inMinutes(1), 'ping:lost');
    // Simulate the delivery event being lost entirely.
    await ctx.db.delete(outboxEvents).where(eq(outboxEvents.id, event.id));

    ctx.clock.advance(3 * 60_000);
    expect((await services.reconciler.run()).overdueJobsRequeued).toBe(0); // still within grace

    ctx.clock.advance(5 * 60_000);
    expect((await services.reconciler.run()).overdueJobsRequeued).toBe(1);
    const [repair] = await ctx.db.select().from(outboxEvents);
    expect(await services.processor.process(repair!.id)).toEqual({ status: 'completed' });
    expect((await jobRow('ping:lost')).status).toBe('completed');

    // Nothing left to repair.
    ctx.clock.advance(10 * 60_000);
    expect((await services.reconciler.run()).overdueJobsRequeued).toBe(0);
  });

  it('rejects unknown job types at schedule time', async () => {
    await expect(schedule('no.such.job', {}, inMinutes(1), 'x')).rejects.toThrow(
      /Unknown job type/,
    );
    expect(await ctx.db.select().from(scheduledJobs)).toHaveLength(0);
  });
});
