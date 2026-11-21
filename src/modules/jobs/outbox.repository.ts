import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import { outboxEvents, type OutboxEventRow } from './jobs.schema.js';
import type { NewOutboxEvent } from './jobs.types.js';

export class OutboxRepository {
  constructor(private readonly db: DbExecutor) {}

  /** Inserts events; duplicates (same idempotency key) are skipped and not returned. */
  async insert(events: NewOutboxEvent[], now: Date): Promise<OutboxEventRow[]> {
    if (events.length === 0) return [];
    return this.db
      .insert(outboxEvents)
      .values(
        events.map((e) => ({
          eventType: e.eventType,
          payload: e.payload,
          idempotencyKey: e.idempotencyKey,
          userId: e.userId ?? null,
          aggregateType: e.aggregateType ?? null,
          aggregateId: e.aggregateId ?? null,
          availableAt: e.availableAt ?? now,
          maxAttempts: e.maxAttempts ?? 8,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing({ target: outboxEvents.idempotencyKey })
      .returning();
  }

  async findById(id: string): Promise<OutboxEventRow | undefined> {
    const [row] = await this.db.select().from(outboxEvents).where(eq(outboxEvents.id, id)).limit(1);
    return row;
  }

  async findByIdempotencyKey(key: string): Promise<OutboxEventRow | undefined> {
    const [row] = await this.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.idempotencyKey, key))
      .limit(1);
    return row;
  }

  /**
   * Atomically claims one due event for processing. SKIP LOCKED means a concurrent
   * claimer never blocks; it simply gets nothing. Expired leases (crashed workers) are
   * claimable again. Returns undefined when not claimable right now.
   */
  async claim(
    id: string,
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<OutboxEventRow | undefined> {
    const lockedUntil = new Date(now.getTime() + leaseMs);
    const result = await this.db.execute<Record<string, unknown>>(sql`
      UPDATE outbox_events
         SET status = 'processing',
             locked_by = ${workerId},
             locked_until = ${lockedUntil.toISOString()}::timestamptz,
             attempts = attempts + 1,
             updated_at = ${now.toISOString()}::timestamptz
       WHERE id IN (
         SELECT id FROM outbox_events
          WHERE id = ${id}
            AND available_at <= ${now.toISOString()}::timestamptz
            AND (status IN ('pending', 'dispatched', 'failed')
                 OR (status = 'processing' AND locked_until < ${now.toISOString()}::timestamptz))
          FOR UPDATE SKIP LOCKED)
      RETURNING id`);
    if (result.rows.length === 0) return undefined;
    return this.findById(id);
  }

  async complete(id: string, workerId: string, now: Date): Promise<boolean> {
    const rows = await this.db
      .update(outboxEvents)
      .set({
        status: 'completed',
        processedAt: now,
        lockedBy: null,
        lockedUntil: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(outboxEvents.id, id),
          eq(outboxEvents.lockedBy, workerId),
          eq(outboxEvents.status, 'processing'),
        ),
      )
      .returning({ id: outboxEvents.id });
    return rows.length > 0;
  }

  /** Records a failed attempt and makes the event due again at `availableAt`. */
  async scheduleRetry(
    id: string,
    workerId: string,
    availableAt: Date,
    error: { message: string; at: string; attempt: number },
    now: Date,
  ): Promise<OutboxEventRow | undefined> {
    const [row] = await this.db
      .update(outboxEvents)
      .set({
        status: 'failed',
        availableAt,
        lastError: error,
        lockedBy: null,
        lockedUntil: null,
        dispatchedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(outboxEvents.id, id),
          eq(outboxEvents.lockedBy, workerId),
          eq(outboxEvents.status, 'processing'),
        ),
      )
      .returning();
    return row;
  }

  async markDead(
    id: string,
    error: { message: string; at: string; attempt: number },
    now: Date,
    workerId?: string,
  ): Promise<OutboxEventRow | undefined> {
    const conditions = [eq(outboxEvents.id, id)];
    if (workerId) conditions.push(eq(outboxEvents.lockedBy, workerId));
    const [row] = await this.db
      .update(outboxEvents)
      .set({
        status: 'dead',
        lastError: error,
        lockedBy: null,
        lockedUntil: null,
        processedAt: now,
        updatedAt: now,
      })
      .where(and(...conditions))
      .returning();
    return row;
  }

  /** After a successful hand-off to the delivery mechanism. */
  async markDispatched(ids: string[], now: Date): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .update(outboxEvents)
      .set({
        status: sql`CASE WHEN ${outboxEvents.status} IN ('pending', 'failed') THEN 'dispatched'::outbox_status ELSE ${outboxEvents.status} END`,
        dispatchCount: sql`${outboxEvents.dispatchCount} + 1`,
        dispatchedAt: now,
        updatedAt: now,
      })
      .where(inArray(outboxEvents.id, ids));
  }

  /** Events that were never successfully handed off (or failed and need re-dispatch). */
  async findUndispatched(limit: number): Promise<OutboxEventRow[]> {
    return this.db
      .select()
      .from(outboxEvents)
      .where(inArray(outboxEvents.status, ['pending', 'failed']))
      .orderBy(outboxEvents.availableAt)
      .limit(limit);
  }

  /** Dispatched and due long ago but never processed — the delivery was probably lost. */
  async findLostDeliveries(dueBefore: Date, limit: number): Promise<OutboxEventRow[]> {
    return this.db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.status, 'dispatched'), lt(outboxEvents.availableAt, dueBefore)))
      .orderBy(outboxEvents.availableAt)
      .limit(limit);
  }

  /** Releases expired leases from crashed/timed-out invocations. */
  async recoverStale(now: Date): Promise<{ retried: OutboxEventRow[]; dead: OutboxEventRow[] }> {
    const stale = await this.db.execute<{ id: string; attempts: number; max_attempts: number }>(sql`
      SELECT id, attempts, max_attempts FROM outbox_events
       WHERE status = 'processing' AND locked_until < ${now.toISOString()}::timestamptz
       FOR UPDATE SKIP LOCKED`);
    const retried: OutboxEventRow[] = [];
    const dead: OutboxEventRow[] = [];
    for (const row of stale.rows) {
      const error = {
        message: 'Lease expired before completion',
        at: now.toISOString(),
        attempt: row.attempts,
      };
      const exhausted = row.attempts >= row.max_attempts;
      // Re-checks status so a worker that finished in the meantime is never overwritten.
      const [r] = await this.db
        .update(outboxEvents)
        .set(
          exhausted
            ? {
                status: 'dead',
                lastError: error,
                lockedBy: null,
                lockedUntil: null,
                processedAt: now,
                updatedAt: now,
              }
            : {
                status: 'failed',
                availableAt: now,
                lastError: error,
                lockedBy: null,
                lockedUntil: null,
                dispatchedAt: null,
                updatedAt: now,
              },
        )
        .where(
          and(
            eq(outboxEvents.id, row.id),
            eq(outboxEvents.status, 'processing'),
            lt(outboxEvents.lockedUntil, now),
          ),
        )
        .returning();
      if (r) (exhausted ? dead : retried).push(r);
    }
    return { retried, dead };
  }

  async purgeCompleted(before: Date): Promise<number> {
    const rows = await this.db
      .delete(outboxEvents)
      .where(and(eq(outboxEvents.status, 'completed'), lt(outboxEvents.processedAt, before)))
      .returning({ id: outboxEvents.id });
    return rows.length;
  }
}
