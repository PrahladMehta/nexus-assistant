import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, DbExecutor } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import {
  scheduledJobs,
  workflowRuns,
  type OutboxEventRow,
  type ScheduledJobRow,
} from './jobs.schema.js';
import type { EventHandler, JobRunResult } from './jobs.types.js';
import { PermanentJobError } from './jobs.types.js';
import type { HandlerRegistry } from './handler-registry.js';
import type { OutboxService } from './outbox.service.js';

export const SCHEDULED_JOB_EVENT = 'scheduled_job.run';
const JobEventPayload = z.object({ jobId: z.uuid(), version: z.number().int().positive() });

export interface ScheduleJobInput {
  userId: string | null;
  jobType: string;
  payload: Record<string, unknown>;
  runAt: Date;
  /** One live job per key (e.g. `reminder:<id>`); scheduling again reschedules it. */
  dedupeKey: string;
}

export const jobEventKey = (job: Pick<ScheduledJobRow, 'id' | 'version'>, suffix = '') =>
  `sj:${job.id}:v${job.version}${suffix}`;

/**
 * Durable scheduled work. The job row is the source of truth; delivery is an outbox
 * event with available_at = run_at (QStash `notBefore`). Rescheduling or cancelling bumps
 * `version`, so any in-flight delivery for an older version is ignored on arrival.
 */
export class ScheduledJobsService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly outbox: OutboxService,
    private readonly registry: HandlerRegistry,
  ) {}

  /** Creates or reschedules a job inside the caller's transaction. Flush the returned events after commit. */
  async schedule(
    tx: DbExecutor,
    input: ScheduleJobInput,
  ): Promise<{ job: ScheduledJobRow; events: OutboxEventRow[] }> {
    if (!this.registry.jobType(input.jobType))
      throw new Error(`Unknown job type "${input.jobType}"`);
    const now = this.clock.now();
    const [job] = await tx
      .insert(scheduledJobs)
      .values({
        userId: input.userId,
        jobType: input.jobType,
        payload: input.payload,
        runAt: input.runAt,
        dedupeKey: input.dedupeKey,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: scheduledJobs.dedupeKey,
        set: {
          jobType: input.jobType,
          payload: input.payload,
          runAt: input.runAt,
          status: 'scheduled',
          version: sql`${scheduledJobs.version} + 1`,
          attempts: 0,
          lastError: null,
          completedAt: null,
          updatedAt: now,
        },
      })
      .returning();
    if (!job) throw new Error('Failed to upsert scheduled job');
    const events = await this.outbox.enqueue(tx, [this.deliveryEvent(job)]);
    return { job, events };
  }

  /** Cancels a live job (any pending delivery becomes stale). Returns null if nothing was live. */
  async cancel(tx: DbExecutor, dedupeKey: string): Promise<ScheduledJobRow | null> {
    const [job] = await tx
      .update(scheduledJobs)
      .set({
        status: 'cancelled',
        version: sql`${scheduledJobs.version} + 1`,
        updatedAt: this.clock.now(),
      })
      .where(
        and(
          eq(scheduledJobs.dedupeKey, dedupeKey),
          inArray(scheduledJobs.status, ['scheduled', 'running', 'failed']),
        ),
      )
      .returning();
    return job ?? null;
  }

  async findByDedupeKey(dedupeKey: string): Promise<ScheduledJobRow | undefined> {
    const [job] = await this.db
      .select()
      .from(scheduledJobs)
      .where(eq(scheduledJobs.dedupeKey, dedupeKey))
      .limit(1);
    return job;
  }

  deliveryEvent(job: ScheduledJobRow, keySuffix = '') {
    return {
      eventType: SCHEDULED_JOB_EVENT,
      payload: { jobId: job.id, version: job.version },
      idempotencyKey: jobEventKey(job, keySuffix),
      userId: job.userId,
      aggregateType: 'scheduled_job',
      aggregateId: job.id,
      availableAt: job.runAt,
    };
  }

  /** The outbox handler that runs scheduled jobs. */
  eventHandler(): EventHandler<typeof JobEventPayload> {
    const Payload = JobEventPayload;
    return {
      eventType: SCHEDULED_JOB_EVENT,
      payload: Payload,
      timeoutMs: 120_000,
      handle: async ({ jobId, version }, ctx) => {
        // Claim the job: only the matching, still-live version may run.
        const [job] = await this.db
          .update(scheduledJobs)
          .set({
            status: 'running',
            attempts: sql`${scheduledJobs.attempts} + 1`,
            updatedAt: ctx.now,
          })
          .where(
            and(
              eq(scheduledJobs.id, jobId),
              eq(scheduledJobs.version, version),
              inArray(scheduledJobs.status, ['scheduled', 'failed', 'running']),
            ),
          )
          .returning();
        if (!job) {
          ctx.logger.info({ jobId, version }, 'stale or cancelled scheduled job delivery ignored');
          return;
        }
        const type = this.registry.jobType(job.jobType);
        if (!type) throw new PermanentJobError(`Unknown job type "${job.jobType}"`);
        const parsed = type.payload.safeParse(job.payload);
        if (!parsed.success)
          throw new PermanentJobError(`Invalid job payload: ${parsed.error.message}`);

        const [run] = await this.db
          .insert(workflowRuns)
          .values({
            userId: job.userId,
            workflowType: job.jobType,
            trigger: 'schedule',
            input: job.payload,
            scheduledJobId: job.id,
            outboxEventId: ctx.event.id,
            startedAt: ctx.now,
          })
          .returning({ id: workflowRuns.id });

        let result: JobRunResult | void;
        try {
          result = await type.run(parsed.data, {
            job,
            now: ctx.now,
            signal: ctx.signal,
            logger: ctx.logger,
            workflowRunId: run!.id,
          });
        } catch (err) {
          const message = (err as Error)?.message ?? String(err);
          const at = this.clock.now();
          await this.db
            .update(scheduledJobs)
            .set({
              status: 'failed',
              lastError: { message: message.slice(0, 1000), at: at.toISOString() },
              updatedAt: at,
            })
            .where(and(eq(scheduledJobs.id, job.id), eq(scheduledJobs.version, version)));
          await this.db
            .update(workflowRuns)
            .set({ status: 'failed', error: { message: message.slice(0, 1000) }, completedAt: at })
            .where(eq(workflowRuns.id, run!.id));
          throw err;
        }

        const at = this.clock.now();
        const events = await this.db.transaction(async (tx) => {
          await tx
            .update(workflowRuns)
            .set({ status: 'completed', output: result?.output ?? {}, completedAt: at })
            .where(eq(workflowRuns.id, run!.id));
          if (result?.nextRunAt) {
            // Recurring: reschedule under the same key (version bump → new delivery event).
            const next = await this.schedule(tx, {
              userId: job.userId,
              jobType: job.jobType,
              payload: job.payload,
              runAt: result.nextRunAt,
              dedupeKey: job.dedupeKey,
            });
            return next.events;
          }
          await tx
            .update(scheduledJobs)
            .set({ status: 'completed', completedAt: at, updatedAt: at })
            .where(and(eq(scheduledJobs.id, job.id), eq(scheduledJobs.version, version)));
          return [];
        });
        await this.outbox.flush(events);
      },
      onDead: async (payload, { now }) => {
        if (!payload) return;
        const { jobId, version } = payload;
        await this.db
          .update(scheduledJobs)
          .set({ status: 'dead', updatedAt: now })
          .where(and(eq(scheduledJobs.id, jobId), eq(scheduledJobs.version, version)));
      },
    };
  }
}
