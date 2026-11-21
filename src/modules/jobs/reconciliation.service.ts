import { and, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import { rateLimits } from '../../core/security/rate-limit.schema.js';
import { sessions } from '../auth/auth.schema.js';
import { scheduledJobs, workflowRuns, type ScheduledJobRow } from './jobs.schema.js';
import { OutboxRepository } from './outbox.repository.js';
import type { OutboxService } from './outbox.service.js';
import type { ScheduledJobsService } from './scheduled-jobs.service.js';

export interface ReconcileOptions {
  batchSize: number;
  /** A dispatched event still unprocessed this long after it was due is re-delivered. */
  lostDeliveryAfterMs: number;
  /** A scheduled job this far past run_at with no live delivery event is re-enqueued. */
  overdueJobGraceMs: number;
  completedEventRetentionMs: number;
  sessionRetentionMs: number;
  rateLimitRetentionMs: number;
}

export const DEFAULT_RECONCILE_OPTIONS: ReconcileOptions = {
  batchSize: 200,
  lostDeliveryAfterMs: 15 * 60_000,
  overdueJobGraceMs: 5 * 60_000,
  completedEventRetentionMs: 7 * 24 * 3600_000,
  sessionRetentionMs: 7 * 24 * 3600_000,
  rateLimitRetentionMs: 24 * 3600_000,
};

export interface ReconcileReport {
  staleRecovered: number;
  staleDeadLettered: number;
  redispatched: number;
  lostDeliveriesRedispatched: number;
  overdueJobsRequeued: number;
  purged: { outboxEvents: number; sessions: number; rateLimits: number };
  /** Results of module-provided repair tasks (e.g. agent approvals/runs). */
  extensions: Record<string, unknown>;
}

export type ReconcileExtension = () => Promise<unknown>;

/**
 * Periodic repair (QStash schedule every 5 min). Postgres is the source of truth, so
 * anything a crash, lost publish or lost delivery left behind is found here and redone.
 */
export class ReconciliationService {
  private readonly opts: ReconcileOptions;
  private readonly extensions = new Map<string, ReconcileExtension>();

  /** Lets other modules add repair tasks without the jobs module depending on them. */
  addExtension(name: string, task: ReconcileExtension): void {
    if (this.extensions.has(name)) throw new Error(`Duplicate reconcile extension ${name}`);
    this.extensions.set(name, task);
  }

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly outbox: OutboxService,
    private readonly jobs: ScheduledJobsService,
    opts: Partial<ReconcileOptions> = {},
  ) {
    this.opts = { ...DEFAULT_RECONCILE_OPTIONS, ...opts };
  }

  async run(): Promise<ReconcileReport> {
    const now = this.clock.now();
    const [run] = await this.db
      .insert(workflowRuns)
      .values({ workflowType: 'jobs.reconcile', trigger: 'schedule', startedAt: now })
      .returning({ id: workflowRuns.id });

    try {
      const report = await this.reconcile(now);
      await this.db
        .update(workflowRuns)
        .set({
          status: 'completed',
          output: report as unknown as Record<string, unknown>,
          completedAt: this.clock.now(),
        })
        .where(eq(workflowRuns.id, run!.id));
      if (
        report.staleRecovered ||
        report.redispatched ||
        report.lostDeliveriesRedispatched ||
        report.overdueJobsRequeued
      ) {
        this.logger.info({ report }, 'reconciliation repaired state');
      }
      return report;
    } catch (err) {
      await this.db
        .update(workflowRuns)
        .set({
          status: 'failed',
          error: { message: (err as Error).message },
          completedAt: this.clock.now(),
        })
        .where(eq(workflowRuns.id, run!.id));
      throw err;
    }
  }

  private async reconcile(now: Date): Promise<ReconcileReport> {
    const repo = new OutboxRepository(this.db);

    // 1. Leases that expired mid-processing (crash / timeout).
    const stale = await this.db.transaction((tx) => new OutboxRepository(tx).recoverStale(now));

    // 2. Events never handed to the delivery mechanism (publish failed after commit, or retry pending).
    const undispatched = await repo.findUndispatched(this.opts.batchSize);
    await this.outbox.flush(undispatched);

    // 3. Delivery verification: dispatched + due long ago but never processed.
    const lost = await repo.findLostDeliveries(
      new Date(now.getTime() - this.opts.lostDeliveryAfterMs),
      this.opts.batchSize,
    );
    await this.outbox.flush(lost);

    // 4. Overdue scheduled jobs whose delivery event is gone (completed/dead/missing) — re-enqueue.
    const overdueJobs = await this.findOverdueJobsWithoutLiveEvent(now);
    const repairEvents = await this.db.transaction(async (tx) => {
      const evs = [];
      for (const job of overdueJobs) {
        evs.push(
          ...(await this.outbox.enqueue(tx, [this.jobs.deliveryEvent(job, `:r${now.getTime()}`)])),
        );
      }
      return evs;
    });
    await this.outbox.flush(repairEvents);

    // 5. Housekeeping.
    const purgedEvents = await repo.purgeCompleted(
      new Date(now.getTime() - this.opts.completedEventRetentionMs),
    );
    const sessionCutoff = new Date(now.getTime() - this.opts.sessionRetentionMs);
    const purgedSessions = await this.db
      .delete(sessions)
      .where(
        or(
          lt(sessions.expiresAt, sessionCutoff),
          and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, sessionCutoff)),
        ),
      )
      .returning({ id: sessions.id });
    const purgedLimits = await this.db
      .delete(rateLimits)
      .where(lt(rateLimits.windowStart, new Date(now.getTime() - this.opts.rateLimitRetentionMs)))
      .returning({ key: rateLimits.key });

    return {
      extensions: await this.runExtensions(),
      staleRecovered: stale.retried.length,
      staleDeadLettered: stale.dead.length,
      redispatched: undispatched.length,
      lostDeliveriesRedispatched: lost.length,
      overdueJobsRequeued: repairEvents.length,
      purged: {
        outboxEvents: purgedEvents,
        sessions: purgedSessions.length,
        rateLimits: purgedLimits.length,
      },
    };
  }

  private async runExtensions(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [name, task] of this.extensions) {
      try {
        out[name] = await task();
      } catch (err) {
        // One failing extension must not block the core repair work.
        this.logger.error({ err, extension: name }, 'reconcile extension failed');
        out[name] = { error: (err as Error).message };
      }
    }
    return out;
  }

  private async findOverdueJobsWithoutLiveEvent(now: Date): Promise<ScheduledJobRow[]> {
    const cutoff = new Date(now.getTime() - this.opts.overdueJobGraceMs);
    return this.db
      .select()
      .from(scheduledJobs)
      .where(
        and(
          inArray(scheduledJobs.status, ['scheduled', 'running', 'failed']),
          lt(scheduledJobs.runAt, cutoff),
          sql`NOT EXISTS (
            SELECT 1 FROM outbox_events e
             WHERE e.aggregate_type = 'scheduled_job'
               AND e.aggregate_id = ${scheduledJobs.id}
               AND (e.payload->>'version')::int = ${scheduledJobs.version}
               AND e.status IN ('pending', 'dispatched', 'processing', 'failed'))`,
        ),
      )
      .limit(this.opts.batchSize);
  }
}
