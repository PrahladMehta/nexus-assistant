import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Database, DbExecutor } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors/app-error.js';
import { buildPage, decodeCursor } from '../../core/http/pagination.js';
import { periodRange } from '../../core/time/periods.js';
import { AuditService } from '../audit/audit.service.js';
import type { ConversationsService } from '../conversations/conversations.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import type { OutboxEventRow } from '../jobs/jobs.schema.js';
import type { JobTypeHandler } from '../jobs/jobs.types.js';
import type { ScheduledJobsService } from '../jobs/scheduled-jobs.service.js';
import { describeRecurrence, nextOccurrence } from './recurrence.js';
import { RemindersRepository } from './reminders.repository.js';
import type { Recurrence, ReminderLogRow, ReminderRow } from './reminders.schema.js';
import type {
  CreateReminderBody,
  ListRemindersQuery,
  UpdateReminderBody,
} from './reminders.validation.js';

export const REMINDER_JOB = 'reminder.deliver';
const MIN_LEAD_MS = 30_000;
const MAX_HORIZON_MS = 5 * 365 * 24 * 3600_000;
/** A delivery may run this early (clock skew between QStash and us). */
const EARLY_TOLERANCE_MS = 60_000;

export type ReminderActor = { type: 'user' } | { type: 'agent'; runId: string };

export interface Reminder {
  id: string;
  title: string;
  notes: string | null;
  dueAt: string;
  /** dueAt in the reminder's time zone, for display. */
  dueAtLocal: string;
  timezone: string;
  recurrence: Recurrence | null;
  repeats: string | null;
  status: ReminderRow['status'];
  occurrenceCount: number;
  channels: string[];
  lastDeliveredAt: string | null;
  createdAt: string;
}

export interface ReminderLog {
  event: ReminderLogRow['event'];
  occurrenceAt: string | null;
  channel: string | null;
  details: Record<string, unknown>;
  at: string;
}

export function toReminder(row: ReminderRow): Reminder {
  return {
    id: row.id,
    title: row.title,
    notes: row.notes,
    dueAt: row.dueAt.toISOString(),
    dueAtLocal: DateTime.fromJSDate(row.dueAt, { zone: row.timezone }).toFormat(
      'ccc d LLL yyyy, HH:mm ZZZZ',
    ),
    timezone: row.timezone,
    recurrence: row.recurrence ?? null,
    repeats: row.recurrence ? describeRecurrence(row.recurrence) : null,
    status: row.status,
    occurrenceCount: row.occurrenceCount,
    channels: row.channels,
    lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

const toLog = (l: ReminderLogRow): ReminderLog => ({
  event: l.event,
  occurrenceAt: l.occurrenceAt?.toISOString() ?? null,
  channel: l.channel,
  details: l.details,
  at: l.createdAt.toISOString(),
});

/** Where a due reminder is sent. Delivery runs inside the reminder's transaction. */
export interface ReminderChannelHandler {
  name: string;
  deliver(input: {
    reminder: ReminderRow;
    occurrenceAt: Date;
    tx: DbExecutor;
    attempt: number;
  }): Promise<void>;
}

export class RemindersService {
  private readonly channels = new Map<string, ReminderChannelHandler>();

  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly settings: SettingsService,
    private readonly jobs: ScheduledJobsService,
    private readonly flush: (events: OutboxEventRow[]) => Promise<void>,
    conversations: ConversationsService,
  ) {
    // In-app: a message in the user's "Reminders" conversation.
    this.registerChannel({
      name: 'in_app',
      deliver: async ({ reminder, occurrenceAt, tx }) => {
        const conversation = await conversations.getOrCreateSystemConversation(
          reminder.userId,
          'reminders',
          'Reminders',
        );
        const content = [`⏰ Reminder: ${reminder.title}`, reminder.notes]
          .filter(Boolean)
          .join('\n\n');
        await conversations.appendMessage(
          reminder.userId,
          conversation.id,
          {
            role: 'assistant',
            content,
            contentJson: { reminderId: reminder.id, occurrenceAt: occurrenceAt.toISOString() },
          },
          tx,
        );
      },
    });
  }

  private channelCheck: (userId: string, channels: string[]) => Promise<void> = async () => {};

  /** e.g. email needs a connected Google account. */
  setChannelValidator(check: (userId: string, channels: string[]) => Promise<void>): void {
    this.channelCheck = check;
  }

  registerChannel(channel: ReminderChannelHandler): void {
    this.channels.set(channel.name, channel);
  }

  private dedupeKey(id: string): string {
    return `reminder:${id}`;
  }

  private validateDue(dueAt: Date): void {
    const now = this.clock.now().getTime();
    if (dueAt.getTime() < now + MIN_LEAD_MS) {
      throw new ValidationError('The reminder time must be in the future', [
        { path: 'dueAt', message: 'Must be in the future' },
      ]);
    }
    if (dueAt.getTime() > now + MAX_HORIZON_MS) {
      throw new ValidationError('Reminders can be at most 5 years ahead', [
        { path: 'dueAt', message: 'Too far ahead' },
      ]);
    }
  }

  async create(
    userId: string,
    body: CreateReminderBody,
    opts: { idempotencyKey?: string | null; runId?: string },
  ): Promise<{ reminder: Reminder; created: boolean }> {
    const repo = new RemindersRepository(this.db);
    if (opts.idempotencyKey) {
      const existing = await repo.findByIdempotencyKey(userId, opts.idempotencyKey);
      if (existing) return { reminder: toReminder(existing), created: false };
    }
    const dueAt = new Date(body.dueAt);
    this.validateDue(dueAt);
    if (body.channels) await this.channelCheck(userId, body.channels);
    const { timezone } = await this.settings.get(userId);
    const now = this.clock.now();

    const result = await this.db.transaction(async (tx) => {
      const r = new RemindersRepository(tx);
      const row = await r.insert({
        userId,
        title: body.title,
        notes: body.notes ?? null,
        dueAt,
        anchorAt: dueAt,
        timezone,
        recurrence: body.recurrence ?? null,
        channels: body.channels ?? ['in_app'],
        createdByRunId: opts.runId ?? null,
        idempotencyKey: opts.idempotencyKey ?? null,
        createdAt: now,
        updatedAt: now,
      });
      if (!row) return null; // idempotency race
      await r.log({
        reminderId: row.id,
        userId,
        event: 'created',
        occurrenceAt: dueAt,
        createdAt: now,
      });
      const { events } = await this.jobs.schedule(tx, {
        userId,
        jobType: REMINDER_JOB,
        payload: { reminderId: row.id },
        runAt: dueAt,
        dedupeKey: this.dedupeKey(row.id),
      });
      return { row, events };
    });
    if (!result) {
      const existing = await repo.findByIdempotencyKey(userId, opts.idempotencyKey ?? '');
      if (!existing) throw new ConflictError('Could not create the reminder');
      return { reminder: toReminder(existing), created: false };
    }
    await this.flush(result.events);
    return { reminder: toReminder(result.row), created: true };
  }

  async get(userId: string, id: string): Promise<Reminder & { logs: ReminderLog[] }> {
    const repo = new RemindersRepository(this.db);
    const row = await repo.findById(userId, id);
    if (!row) throw new NotFoundError('Reminder');
    return { ...toReminder(row), logs: (await repo.logsFor(id, 20)).map(toLog) };
  }

  async list(
    userId: string,
    query: ListRemindersQuery,
  ): Promise<{ items: Reminder[]; nextCursor: string | null }> {
    const { timezone } = await this.settings.get(userId);
    let from: Date | undefined;
    let to: Date | undefined;
    const range = query.period
      ? periodRange(query.period, this.clock.now(), timezone)
      : query.from || query.to
        ? { from: query.from, to: query.to }
        : null;
    if (range?.from)
      from = DateTime.fromISO(range.from, { zone: timezone }).startOf('day').toJSDate();
    if (range?.to) to = DateTime.fromISO(range.to, { zone: timezone }).endOf('day').toJSDate();
    const rows = await new RemindersRepository(this.db).list(userId, {
      status: query.status,
      from,
      to,
      limit: query.limit,
      cursor: decodeCursor(query.cursor),
    });
    const page = buildPage(rows, query.limit, (r) => ({
      sortKey: r.dueAt.toISOString(),
      id: r.id,
    }));
    return { items: page.items.map(toReminder), nextCursor: page.nextCursor };
  }

  async update(
    userId: string,
    id: string,
    body: UpdateReminderBody,
    ctx: RequestContext,
    actor: ReminderActor,
  ): Promise<Reminder> {
    if (body.dueAt) this.validateDue(new Date(body.dueAt));
    if (body.channels) await this.channelCheck(userId, body.channels);
    const now = this.clock.now();
    const { row, events } = await this.db.transaction(async (tx) => {
      const repo = new RemindersRepository(tx);
      const existing = await repo.lock(id);
      if (!existing || existing.userId !== userId) throw new NotFoundError('Reminder');
      if (existing.status !== 'scheduled')
        throw new ConflictError(`Reminder is already ${existing.status}`);

      const timing = body.dueAt !== undefined || body.recurrence !== undefined;
      const dueAt = body.dueAt ? new Date(body.dueAt) : existing.dueAt;
      const patch: Partial<ReminderRow> = { updatedAt: now };
      if (body.title !== undefined) patch.title = body.title;
      if (body.notes !== undefined) patch.notes = body.notes;
      if (body.channels !== undefined) patch.channels = body.channels;
      if (timing) {
        // A new time or rule starts a new series from the new first occurrence.
        Object.assign(patch, {
          dueAt,
          anchorAt: dueAt,
          occurrenceCount: 0,
          recurrence: body.recurrence === undefined ? existing.recurrence : body.recurrence,
        });
      }
      const updated = (await repo.update(id, patch))!;
      let events: OutboxEventRow[] = [];
      if (timing) {
        events = (
          await this.jobs.schedule(tx, {
            userId,
            jobType: REMINDER_JOB,
            payload: { reminderId: id },
            runAt: dueAt,
            dedupeKey: this.dedupeKey(id),
          })
        ).events;
      }
      await repo.log({
        reminderId: id,
        userId,
        event: timing ? 'rescheduled' : 'updated',
        occurrenceAt: updated.dueAt,
        details: timing
          ? { from: existing.dueAt.toISOString(), to: dueAt.toISOString() }
          : { fields: Object.keys(body) },
        createdAt: now,
      });
      await this.audit(tx, userId, actor, 'reminder.updated', id, ctx, {
        fields: Object.keys(body),
      });
      return { row: updated, events };
    });
    await this.flush(events);
    return toReminder(row);
  }

  async cancel(
    userId: string,
    id: string,
    ctx: RequestContext,
    actor: ReminderActor,
  ): Promise<Reminder> {
    const now = this.clock.now();
    const row = await this.db.transaction(async (tx) => {
      const repo = new RemindersRepository(tx);
      const existing = await repo.lock(id);
      if (!existing || existing.userId !== userId) throw new NotFoundError('Reminder');
      if (existing.status !== 'scheduled')
        throw new ConflictError(`Reminder is already ${existing.status}`);
      const updated = (await repo.update(id, {
        status: 'cancelled',
        cancelledAt: now,
        updatedAt: now,
      }))!;
      // Bumps the job version: any delivery already in flight becomes a no-op.
      await this.jobs.cancel(tx, this.dedupeKey(id));
      await repo.log({
        reminderId: id,
        userId,
        event: 'cancelled',
        occurrenceAt: existing.dueAt,
        createdAt: now,
      });
      await this.audit(tx, userId, actor, 'reminder.cancelled', id, ctx, {
        title: existing.title,
        dueAt: existing.dueAt.toISOString(),
      });
      return updated;
    });
    return toReminder(row);
  }

  /**
   * Delivers the current occurrence exactly once per channel (unique index on the
   * delivery log), then advances recurring reminders. Safe to call repeatedly.
   */
  async deliverDue(
    reminderId: string,
    opts: { force?: boolean; attempt?: number } = {},
  ): Promise<{ delivered: boolean; reason?: string; next: Date | null }> {
    const now = this.clock.now();
    return this.db.transaction(async (tx) => {
      const repo = new RemindersRepository(tx);
      const reminder = await repo.lock(reminderId);
      if (!reminder) return { delivered: false, reason: 'not_found', next: null };
      if (reminder.status !== 'scheduled') {
        await repo.log({
          reminderId,
          userId: reminder.userId,
          event: 'skipped_stale',
          occurrenceAt: reminder.dueAt,
          details: { status: reminder.status },
          createdAt: now,
        });
        return { delivered: false, reason: reminder.status, next: null };
      }
      const occurrenceAt = reminder.dueAt;
      if (!opts.force && occurrenceAt.getTime() > now.getTime() + EARLY_TOLERANCE_MS) {
        return { delivered: false, reason: 'not_due', next: occurrenceAt };
      }

      let deliveredAny = false;
      const failures: { channel: string; error: string }[] = [];
      for (const name of reminder.channels) {
        const channel = this.channels.get(name);
        if (!channel) {
          failures.push({ channel: name, error: 'unknown channel' });
          continue;
        }
        try {
          // Savepoint per channel: a failing channel rolls back only its own claim.
          const delivered = await tx.transaction(async (sp) => {
            const claimed = await new RemindersRepository(sp).claimDelivery({
              reminderId,
              userId: reminder.userId,
              occurrenceAt,
              channel: name,
              now,
            });
            if (!claimed) return false; // already delivered on this channel
            await channel.deliver({ reminder, occurrenceAt, tx: sp, attempt: opts.attempt ?? 1 });
            return true;
          });
          if (delivered) deliveredAny = true;
        } catch (err) {
          this.logger.warn({ err, reminderId, channel: name }, 'reminder channel delivery failed');
          failures.push({ channel: name, error: (err as Error).message.slice(0, 300) });
        }
      }
      for (const f of failures) {
        await repo.log({
          reminderId,
          userId: reminder.userId,
          event: 'delivery_failed',
          occurrenceAt,
          channel: f.channel,
          details: { error: f.error },
          createdAt: now,
        });
      }
      if (failures.length === reminder.channels.length) {
        // Nothing reached the user: fail so the job is retried (failure logs roll back too,
        // but the warning above is logged).
        throw new Error(
          `All reminder channels failed: ${failures.map((f) => f.channel).join(', ')}`,
        );
      }

      const next = reminder.recurrence
        ? nextOccurrence(
            reminder.recurrence,
            reminder.anchorAt,
            reminder.timezone,
            new Date(Math.max(occurrenceAt.getTime(), now.getTime())),
          )
        : null;
      const status: ReminderRow['status'] = reminder.recurrence
        ? next
          ? 'scheduled'
          : 'completed'
        : 'delivered';
      await repo.update(reminderId, {
        status,
        dueAt: next ?? reminder.dueAt,
        occurrenceCount: reminder.occurrenceCount + 1,
        lastDeliveredAt: now,
        updatedAt: now,
      });
      if (status === 'completed') {
        await repo.log({
          reminderId,
          userId: reminder.userId,
          event: 'completed',
          occurrenceAt,
          createdAt: now,
        });
      }
      if (deliveredAny && now.getTime() - occurrenceAt.getTime() > 5 * 60_000) {
        this.logger.warn(
          { reminderId, lateByMs: now.getTime() - occurrenceAt.getTime() },
          'reminder delivered late',
        );
      }
      return { delivered: deliveredAny, next };
    });
  }

  /** Sends the reminder now (ahead of time) and moves the schedule along. */
  async deliverNow(userId: string, id: string): Promise<Reminder> {
    const existing = await new RemindersRepository(this.db).findById(userId, id);
    if (!existing) throw new NotFoundError('Reminder');
    if (existing.status !== 'scheduled')
      throw new ConflictError(`Reminder is already ${existing.status}`);
    const result = await this.deliverDue(id, { force: true });
    const events = await this.db.transaction(async (tx) => {
      if (result.next) {
        return (
          await this.jobs.schedule(tx, {
            userId,
            jobType: REMINDER_JOB,
            payload: { reminderId: id },
            runAt: result.next,
            dedupeKey: this.dedupeKey(id),
          })
        ).events;
      }
      await this.jobs.cancel(tx, this.dedupeKey(id));
      return [];
    });
    await this.flush(events);
    return toReminder((await new RemindersRepository(this.db).findById(userId, id))!);
  }

  /** The scheduled-job type that fires reminders. */
  jobType(): JobTypeHandler<typeof JobPayload> {
    return {
      jobType: REMINDER_JOB,
      payload: JobPayload,
      run: async ({ reminderId }, { job }) => {
        const result = await this.deliverDue(reminderId, { attempt: job.attempts });
        if (result.reason === 'not_due' && result.next)
          return { nextRunAt: result.next, output: { reason: 'not_due' } };
        return {
          output: { delivered: result.delivered, reason: result.reason ?? null },
          ...(result.next ? { nextRunAt: result.next } : {}),
        };
      },
    };
  }

  private async audit(
    tx: DbExecutor,
    userId: string,
    actor: ReminderActor,
    action: string,
    id: string,
    ctx: RequestContext,
    metadata: Record<string, unknown>,
  ) {
    await new AuditService(tx).record(
      {
        userId,
        actorType: actor.type,
        actorId: actor.type === 'agent' ? actor.runId : userId,
        action,
        resourceType: 'reminder',
        resourceId: id,
        runId: actor.type === 'agent' ? actor.runId : undefined,
        metadata,
      },
      ctx,
    );
  }
}

const JobPayload = z.object({ reminderId: z.uuid() });
