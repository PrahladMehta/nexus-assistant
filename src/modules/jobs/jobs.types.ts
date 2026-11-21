import type { z } from 'zod';
import type { Logger } from '../../core/logging/logger.js';
import type { OutboxEventRow, ScheduledJobRow } from './jobs.schema.js';

export interface NewOutboxEvent {
  eventType: string;
  payload: Record<string, unknown>;
  /** Unique per logical event — a duplicate enqueue is a no-op. */
  idempotencyKey: string;
  userId?: string | null;
  aggregateType?: string;
  aggregateId?: string;
  /** Earliest processing time (delays, scheduled work). Defaults to now. */
  availableAt?: Date;
  maxAttempts?: number;
}

/** Throw from a handler to dead-letter immediately (no retry would ever succeed). */
export class PermanentJobError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PermanentJobError';
  }
}

export interface EventHandlerContext {
  event: OutboxEventRow;
  now: Date;
  signal: AbortSignal;
  logger: Logger;
}

/** Handles one outbox event type. Must be idempotent: delivery is at-least-once. */
export interface EventHandler<S extends z.ZodType = z.ZodType> {
  eventType: string;
  payload: S;
  timeoutMs?: number;
  handle(payload: z.output<S>, ctx: EventHandlerContext): Promise<void>;
  /** Called once when the event is dead-lettered. */
  onDead?(payload: z.output<S> | null, ctx: { event: OutboxEventRow; now: Date }): Promise<void>;
}

export interface JobRunContext {
  job: ScheduledJobRow;
  now: Date;
  signal: AbortSignal;
  logger: Logger;
  workflowRunId: string;
}

export interface JobRunResult {
  output?: Record<string, unknown>;
  /** For recurring jobs: schedule the next occurrence (bumps the job version). */
  nextRunAt?: Date;
}

/** A kind of scheduled job (reminder delivery, daily digest, …). Must be idempotent. */
export interface JobTypeHandler<S extends z.ZodType = z.ZodType> {
  jobType: string;
  payload: S;
  run(payload: z.output<S>, ctx: JobRunContext): Promise<JobRunResult | void>;
}

export type ProcessResult =
  | { status: 'completed' }
  | { status: 'retry_scheduled'; availableAt: string; attempt: number }
  | { status: 'dead'; reason: string }
  | {
      status: 'skipped';
      reason: 'not_found' | 'already_completed' | 'already_dead' | 'locked' | 'lease_lost';
    }
  | { status: 'not_due'; availableAt: string };
