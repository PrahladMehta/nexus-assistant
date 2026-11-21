import { randomUUID } from 'node:crypto';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import { SYSTEM_CONTEXT } from '../../core/http/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import type { OutboxEventRow } from './jobs.schema.js';
import { PermanentJobError, type ProcessResult } from './jobs.types.js';
import type { HandlerRegistry } from './handler-registry.js';
import { OutboxRepository } from './outbox.repository.js';
import type { OutboxService } from './outbox.service.js';

export interface EventProcessorOptions {
  /** How long a claim is valid; must exceed the slowest handler's timeout. */
  leaseMs: number;
  defaultTimeoutMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

export const DEFAULT_PROCESSOR_OPTIONS: EventProcessorOptions = {
  leaseMs: 5 * 60_000,
  defaultTimeoutMs: 60_000,
  retryBaseMs: 30_000,
  retryMaxMs: 60 * 60_000,
};

/**
 * Claims an outbox event (SKIP LOCKED), runs its handler with a timeout, then completes,
 * schedules a retry with exponential backoff, or dead-letters it. Safe to call any number
 * of times for the same event id: duplicate or stale deliveries are no-ops.
 */
export class EventProcessor {
  readonly workerId = `w_${randomUUID()}`;
  private readonly opts: EventProcessorOptions;

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly registry: HandlerRegistry,
    private readonly outbox: OutboxService,
    opts: Partial<EventProcessorOptions> = {},
  ) {
    this.opts = { ...DEFAULT_PROCESSOR_OPTIONS, ...opts };
  }

  backoffMs(attempt: number): number {
    return Math.min(this.opts.retryBaseMs * 2 ** Math.max(0, attempt - 1), this.opts.retryMaxMs);
  }

  async process(eventId: string): Promise<ProcessResult> {
    const repo = new OutboxRepository(this.db);
    const now = this.clock.now();
    const event = await repo.claim(eventId, this.workerId, now, this.opts.leaseMs);
    if (!event) return this.explainUnclaimable(eventId);

    const log = this.logger.child({ eventId, eventType: event.eventType, attempt: event.attempts });
    const handler = this.registry.event(event.eventType);
    if (!handler)
      return this.deadLetter(event, `No handler registered for "${event.eventType}"`, null);

    const parsed = handler.payload.safeParse(event.payload);
    if (!parsed.success)
      return this.deadLetter(event, `Invalid payload: ${parsed.error.message}`, null);

    const timeoutMs = handler.timeoutMs ?? this.opts.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`Handler exceeded ${timeoutMs} ms`)),
      timeoutMs,
    );
    try {
      await Promise.race([
        handler.handle(parsed.data, { event, now, signal: controller.signal, logger: log }),
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
            once: true,
          }),
        ),
      ]);
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      log.warn({ err }, 'event handler failed');
      if (err instanceof PermanentJobError || event.attempts >= event.maxAttempts) {
        return this.deadLetter(event, message, parsed.data);
      }
      return this.scheduleRetry(event, message);
    } finally {
      clearTimeout(timer);
    }

    const completed = await repo.complete(event.id, this.workerId, this.clock.now());
    if (!completed) {
      // Our lease expired and someone else took over; their outcome wins.
      log.warn('lease lost before completion');
      return { status: 'skipped', reason: 'lease_lost' };
    }
    return { status: 'completed' };
  }

  private async scheduleRetry(event: OutboxEventRow, message: string): Promise<ProcessResult> {
    const now = this.clock.now();
    const availableAt = new Date(now.getTime() + this.backoffMs(event.attempts));
    const updated = await new OutboxRepository(this.db).scheduleRetry(
      event.id,
      this.workerId,
      availableAt,
      { message: message.slice(0, 1000), at: now.toISOString(), attempt: event.attempts },
      now,
    );
    if (!updated) return { status: 'skipped', reason: 'lease_lost' };
    await this.outbox.flush([updated]);
    return {
      status: 'retry_scheduled',
      availableAt: availableAt.toISOString(),
      attempt: event.attempts,
    };
  }

  private async deadLetter(
    event: OutboxEventRow,
    reason: string,
    payload: unknown,
  ): Promise<ProcessResult> {
    const now = this.clock.now();
    const dead = await new OutboxRepository(this.db).markDead(
      event.id,
      { message: reason.slice(0, 1000), at: now.toISOString(), attempt: event.attempts },
      now,
      this.workerId,
    );
    if (!dead) return { status: 'skipped', reason: 'lease_lost' };
    this.logger.error(
      { eventId: event.id, eventType: event.eventType, reason },
      'event dead-lettered',
    );
    await new AuditService(this.db).record(
      {
        userId: event.userId,
        actorType: 'system',
        actorId: 'outbox',
        action: 'job.dead_lettered',
        resourceType: 'outbox_event',
        resourceId: event.id,
        metadata: {
          eventType: event.eventType,
          attempts: event.attempts,
          reason: reason.slice(0, 500),
        },
      },
      SYSTEM_CONTEXT,
    );
    const handler = this.registry.event(event.eventType);
    try {
      await handler?.onDead?.(payload as never, { event: dead, now });
    } catch (err) {
      this.logger.error({ err, eventId: event.id }, 'onDead hook failed');
    }
    return { status: 'dead', reason };
  }

  private async explainUnclaimable(eventId: string): Promise<ProcessResult> {
    const existing = await new OutboxRepository(this.db).findById(eventId);
    if (!existing) return { status: 'skipped', reason: 'not_found' };
    if (existing.status === 'completed') return { status: 'skipped', reason: 'already_completed' };
    if (existing.status === 'dead') return { status: 'skipped', reason: 'already_dead' };
    if (existing.availableAt > this.clock.now()) {
      // Delivered early (clock skew or a stale message): re-dispatch for the right time.
      await this.outbox.flush([existing]);
      return { status: 'not_due', availableAt: existing.availableAt.toISOString() };
    }
    return { status: 'skipped', reason: 'locked' };
  }
}
