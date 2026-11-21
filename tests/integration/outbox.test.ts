import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { auditLogs, outboxEvents, workflowRuns } from '../../src/db/schema/index.js';
import { EventProcessor } from '../../src/modules/jobs/event-processor.js';
import { OutboxRepository } from '../../src/modules/jobs/outbox.repository.js';
import { PermanentJobError } from '../../src/modules/jobs/jobs.types.js';
import { createLogger } from '../../src/core/logging/logger.js';
import { createTestContext } from '../helpers/test-app.js';

const ctx = createTestContext(undefined, {
  processorOptions: { retryBaseMs: 30_000, leaseMs: 60_000 },
});
const { services } = ctx;
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

// Test-only handlers, controlled per test.
const behaviour = { fail: 0, permanent: false, hangMs: 0, deadCalls: [] as unknown[] };
const TestPayload = z.object({ n: z.number() });
services.registry.registerEvent({
  eventType: 'test.flaky',
  payload: TestPayload,
  timeoutMs: 200,
  handle: async () => {
    if (behaviour.hangMs) await new Promise((r) => setTimeout(r, behaviour.hangMs));
    if (behaviour.permanent) throw new PermanentJobError('cannot ever succeed');
    if (behaviour.fail > 0) {
      behaviour.fail -= 1;
      throw new Error('transient failure');
    }
  },
  onDead: async (payload) => {
    behaviour.deadCalls.push(payload);
  },
});
beforeEach(() => Object.assign(behaviour, { fail: 0, permanent: false, hangMs: 0, deadCalls: [] }));

async function enqueue(
  eventType: string,
  payload: Record<string, unknown>,
  key: string,
  extra: { availableAt?: Date; maxAttempts?: number } = {},
) {
  const events = await ctx.db.transaction((tx) =>
    services.outbox.enqueue(tx, [{ eventType, payload, idempotencyKey: key, ...extra }]),
  );
  await services.outbox.flush(events);
  return events[0]!;
}

const row = async (id: string) => (await new OutboxRepository(ctx.db).findById(id))!;

describe('transactional outbox', () => {
  it('commits events atomically with the surrounding transaction', async () => {
    await expect(
      ctx.db.transaction(async (tx) => {
        await services.outbox.enqueue(tx, [
          { eventType: 'system.ping', payload: {}, idempotencyKey: 'rolled-back' },
        ]);
        throw new Error('business write failed');
      }),
    ).rejects.toThrow('business write failed');
    expect(await ctx.db.select().from(outboxEvents)).toHaveLength(0);

    const event = await enqueue('system.ping', { note: 'hi' }, 'committed');
    const stored = await row(event.id);
    expect(stored).toMatchObject({ status: 'dispatched', dispatchCount: 1, attempts: 0 });
    expect(ctx.dispatcher.items.map((i) => i.id)).toEqual([event.id]);
  });

  it('ignores duplicate enqueues with the same idempotency key', async () => {
    await enqueue('system.ping', {}, 'same-key');
    const again = await ctx.db.transaction((tx) =>
      services.outbox.enqueue(tx, [
        { eventType: 'system.ping', payload: {}, idempotencyKey: 'same-key' },
      ]),
    );
    expect(again).toEqual([]);
    expect(await ctx.db.select().from(outboxEvents)).toHaveLength(1);
  });

  it('processes an event once; duplicate deliveries are no-ops', async () => {
    const event = await enqueue('system.ping', { note: 'round trip' }, 'ping-1');
    expect(await services.processor.process(event.id)).toEqual({ status: 'completed' });
    expect(await services.processor.process(event.id)).toEqual({
      status: 'skipped',
      reason: 'already_completed',
    });

    const runs = await ctx.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.outboxEventId, event.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'completed', output: { pong: true } });
    expect(await row(event.id)).toMatchObject({ status: 'completed', attempts: 1, lockedBy: null });
  });

  it('lets exactly one of two concurrent claimers run the handler (SKIP LOCKED)', async () => {
    behaviour.hangMs = 80;
    const event = await enqueue('test.flaky', { n: 1 }, 'concurrent');
    const other = new EventProcessor(
      ctx.db,
      ctx.clock,
      createLogger({ level: 'silent' }),
      services.registry,
      services.outbox,
    );
    const results = await Promise.all([
      services.processor.process(event.id),
      other.process(event.id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['completed', 'skipped']);
    expect(results).toContainEqual({ status: 'skipped', reason: 'locked' });
    expect((await row(event.id)).attempts).toBe(1);
  });

  it('retries with exponential backoff and re-dispatches for the retry time', async () => {
    behaviour.fail = 2;
    const event = await enqueue('test.flaky', { n: 1 }, 'retry');
    ctx.dispatcher.items.length = 0;

    const first = await services.processor.process(event.id);
    expect(first).toMatchObject({ status: 'retry_scheduled', attempt: 1 });
    const afterFirst = await row(event.id);
    expect(afterFirst).toMatchObject({ status: 'dispatched', dispatchCount: 2 });
    expect(afterFirst.availableAt.getTime() - ctx.clock.now().getTime()).toBe(30_000);
    expect(afterFirst.lastError).toMatchObject({ message: 'transient failure', attempt: 1 });
    expect(ctx.dispatcher.items).toHaveLength(1);

    // Delivered early → not processed, re-dispatched for the right time.
    expect(await services.processor.process(event.id)).toMatchObject({ status: 'not_due' });

    ctx.clock.advance(30_000);
    expect(await services.processor.process(event.id)).toMatchObject({
      status: 'retry_scheduled',
      attempt: 2,
    });
    expect((await row(event.id)).availableAt.getTime() - ctx.clock.now().getTime()).toBe(60_000);

    ctx.clock.advance(60_000);
    expect(await services.processor.process(event.id)).toEqual({ status: 'completed' });
    expect((await row(event.id)).attempts).toBe(3);
  });

  it('dead-letters after max attempts, audits it and calls onDead', async () => {
    behaviour.fail = 10;
    const event = await enqueue('test.flaky', { n: 7 }, 'dead', { maxAttempts: 2 });
    await services.processor.process(event.id);
    ctx.clock.advance(30_000);
    const result = await services.processor.process(event.id);
    expect(result).toMatchObject({ status: 'dead', reason: 'transient failure' });
    expect(await row(event.id)).toMatchObject({ status: 'dead', attempts: 2 });
    expect(behaviour.deadCalls).toEqual([{ n: 7 }]);

    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'job.dead_lettered'));
    expect(audit).toMatchObject({ actorType: 'system', resourceId: event.id });
    expect(await services.processor.process(event.id)).toEqual({
      status: 'skipped',
      reason: 'already_dead',
    });
  });

  it('dead-letters immediately on permanent errors, unknown types and invalid payloads', async () => {
    behaviour.permanent = true;
    const permanent = await enqueue('test.flaky', { n: 1 }, 'perm');
    expect(await services.processor.process(permanent.id)).toMatchObject({ status: 'dead' });

    const unknown = await enqueue('nobody.handles.this', {}, 'unknown');
    expect(await services.processor.process(unknown.id)).toMatchObject({
      status: 'dead',
      reason: expect.stringContaining('No handler'),
    });

    const invalid = await enqueue('test.flaky', { n: 'not a number' }, 'invalid');
    expect(await services.processor.process(invalid.id)).toMatchObject({
      status: 'dead',
      reason: expect.stringContaining('Invalid payload'),
    });
  });

  it('times out hung handlers and schedules a retry', async () => {
    behaviour.hangMs = 1_000;
    const event = await enqueue('test.flaky', { n: 1 }, 'hang');
    const result = await services.processor.process(event.id);
    expect(result).toMatchObject({ status: 'retry_scheduled' });
    expect((await row(event.id)).lastError?.message).toMatch(/exceeded 200 ms/);
  });

  it('reports unknown ids without failing', async () => {
    expect(await services.processor.process('00000000-0000-4000-8000-000000000000')).toEqual({
      status: 'skipped',
      reason: 'not_found',
    });
  });
});

describe('reconciliation', () => {
  it('re-dispatches events whose publish failed after commit', async () => {
    ctx.dispatcher.failNext = 1;
    const event = await enqueue('system.ping', {}, 'publish-failed');
    expect(await row(event.id)).toMatchObject({ status: 'pending', dispatchCount: 0 });

    const report = await services.reconciler.run();
    expect(report.redispatched).toBe(1);
    expect(await row(event.id)).toMatchObject({ status: 'dispatched', dispatchCount: 1 });
  });

  it('recovers stale leases from crashed workers', async () => {
    const event = await enqueue('system.ping', {}, 'crashed');
    await new OutboxRepository(ctx.db).claim(event.id, 'crashed-worker', ctx.clock.now(), 60_000);
    expect(await services.processor.process(event.id)).toEqual({
      status: 'skipped',
      reason: 'locked',
    });

    ctx.clock.advance(61_000);
    const report = await services.reconciler.run();
    expect(report.staleRecovered).toBe(1);
    expect(await row(event.id)).toMatchObject({ status: 'dispatched', attempts: 1 });
    expect(await services.processor.process(event.id)).toEqual({ status: 'completed' });
  });

  it('dead-letters stale events that already used every attempt', async () => {
    const event = await enqueue('system.ping', {}, 'stale-exhausted', { maxAttempts: 1 });
    await new OutboxRepository(ctx.db).claim(event.id, 'crashed-worker', ctx.clock.now(), 1_000);
    ctx.clock.advance(5_000);
    expect((await services.reconciler.run()).staleDeadLettered).toBe(1);
    expect((await row(event.id)).status).toBe('dead');
  });

  it('re-delivers dispatched events that were never processed, with a fresh dedup id', async () => {
    const event = await enqueue('system.ping', {}, 'lost');
    ctx.dispatcher.items.length = 0;
    ctx.clock.advance(20 * 60_000);
    const report = await services.reconciler.run();
    expect(report.lostDeliveriesRedispatched).toBe(1);
    expect(ctx.dispatcher.items).toEqual([
      expect.objectContaining({ id: event.id, dispatchCount: 1 }),
    ]);
    expect((await row(event.id)).dispatchCount).toBe(2);
  });

  it('purges old completed events and records its own run', async () => {
    const event = await enqueue('system.ping', {}, 'old');
    await services.processor.process(event.id);
    ctx.clock.advance(8 * 24 * 3600_000);
    const report = await services.reconciler.run();
    expect(report.purged.outboxEvents).toBe(1);
    const runs = await ctx.db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.workflowType, 'jobs.reconcile'));
    expect(runs[0]).toMatchObject({ status: 'completed', trigger: 'schedule' });
  });
});
