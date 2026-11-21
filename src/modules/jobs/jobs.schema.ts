import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';

export const outboxStatus = pgEnum('outbox_status', [
  'pending', // written, not yet handed to the delivery mechanism
  'dispatched', // published to QStash (or the inline dispatcher)
  'processing', // claimed by a handler invocation (lease in locked_until)
  'completed',
  'failed', // last attempt failed; will be retried at available_at
  'dead', // gave up — dead letter
]);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    aggregateType: text('aggregate_type'),
    aggregateId: uuid('aggregate_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    /** Prevents the same logical event from being enqueued twice. */
    idempotencyKey: text('idempotency_key').notNull().unique(),
    status: outboxStatus('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(8),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
    lockedBy: text('locked_by'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    /** Part of the QStash deduplication id, so a deliberate re-dispatch is not dropped as a duplicate. */
    dispatchCount: integer('dispatch_count').notNull().default(0),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    lastError: jsonb('last_error').$type<{ message: string; at: string; attempt: number }>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('outbox_events_due_idx')
      .on(t.availableAt)
      .where(sql`${t.status} IN ('pending', 'dispatched', 'failed')`),
    index('outbox_events_lease_idx')
      .on(t.lockedUntil)
      .where(sql`${t.status} = 'processing'`),
    index('outbox_events_aggregate_idx').on(t.aggregateType, t.aggregateId),
  ],
);

export const scheduledJobStatus = pgEnum('scheduled_job_status', [
  'scheduled',
  'running',
  'completed',
  'cancelled',
  'failed',
  'dead',
]);

export const scheduledJobs = pgTable(
  'scheduled_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    jobType: text('job_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    runAt: timestamp('run_at', { withTimezone: true }).notNull(),
    status: scheduledJobStatus('status').notNull().default('scheduled'),
    /** Bumped on every reschedule/cancel; deliveries carrying an older version are ignored. */
    version: integer('version').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    /** e.g. `reminder:<id>` — one live job per logical schedule. */
    dedupeKey: text('dedupe_key').notNull().unique(),
    lastError: jsonb('last_error').$type<{ message: string; at: string }>(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('scheduled_jobs_due_idx')
      .on(t.runAt)
      .where(sql`${t.status} IN ('scheduled', 'running', 'failed')`),
  ],
);

export const workflowTrigger = pgEnum('workflow_trigger', ['schedule', 'agent', 'api', 'system']);
export const workflowStatus = pgEnum('workflow_status', ['running', 'completed', 'failed']);

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    workflowType: text('workflow_type').notNull(),
    trigger: workflowTrigger('trigger').notNull(),
    status: workflowStatus('status').notNull().default('running'),
    input: jsonb('input').$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb('output').$type<Record<string, unknown>>(),
    error: jsonb('error').$type<{ message: string }>(),
    scheduledJobId: uuid('scheduled_job_id').references(() => scheduledJobs.id, {
      onDelete: 'set null',
    }),
    outboxEventId: uuid('outbox_event_id'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [index('workflow_runs_type_started_idx').on(t.workflowType, t.startedAt.desc())],
);

export type OutboxEventRow = typeof outboxEvents.$inferSelect;
export type ScheduledJobRow = typeof scheduledJobs.$inferSelect;
export type WorkflowRunRow = typeof workflowRuns.$inferSelect;
