import { and, asc, desc, eq, gt, gte, lte, or, type SQL } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import type { Cursor } from '../../core/http/pagination.js';
import {
  reminderLogs,
  reminders,
  type ReminderLogRow,
  type ReminderRow,
} from './reminders.schema.js';

export class RemindersRepository {
  constructor(private readonly db: DbExecutor) {}

  async insert(data: typeof reminders.$inferInsert): Promise<ReminderRow | undefined> {
    const [row] = await this.db.insert(reminders).values(data).onConflictDoNothing().returning();
    return row;
  }

  async findById(userId: string, id: string): Promise<ReminderRow | undefined> {
    const [row] = await this.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.id, id), eq(reminders.userId, userId)))
      .limit(1);
    return row;
  }

  async findByIdempotencyKey(userId: string, key: string): Promise<ReminderRow | undefined> {
    const [row] = await this.db
      .select()
      .from(reminders)
      .where(and(eq(reminders.userId, userId), eq(reminders.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  /** Row lock for delivery/cancel/update so they serialise per reminder. */
  async lock(id: string): Promise<ReminderRow | undefined> {
    const [row] = await this.db
      .select()
      .from(reminders)
      .where(eq(reminders.id, id))
      .for('update')
      .limit(1);
    return row;
  }

  async update(
    id: string,
    patch: Partial<typeof reminders.$inferInsert>,
  ): Promise<ReminderRow | undefined> {
    const [row] = await this.db
      .update(reminders)
      .set(patch)
      .where(eq(reminders.id, id))
      .returning();
    return row;
  }

  /** Soonest first; keyset on (due_at, id). Fetches limit+1 rows. */
  async list(
    userId: string,
    opts: {
      status: ReminderRow['status'] | 'all';
      from?: Date;
      to?: Date;
      limit: number;
      cursor: Cursor | null;
    },
  ): Promise<ReminderRow[]> {
    const conditions: (SQL | undefined)[] = [
      eq(reminders.userId, userId),
      opts.status === 'all' ? undefined : eq(reminders.status, opts.status),
      opts.from ? gte(reminders.dueAt, opts.from) : undefined,
      opts.to ? lte(reminders.dueAt, opts.to) : undefined,
    ];
    if (opts.cursor) {
      const ts = new Date(opts.cursor.sortKey);
      conditions.push(
        or(gt(reminders.dueAt, ts), and(eq(reminders.dueAt, ts), gt(reminders.id, opts.cursor.id))),
      );
    }
    return this.db
      .select()
      .from(reminders)
      .where(and(...conditions))
      .orderBy(asc(reminders.dueAt), asc(reminders.id))
      .limit(opts.limit + 1);
  }

  async log(data: typeof reminderLogs.$inferInsert): Promise<void> {
    await this.db.insert(reminderLogs).values(data);
  }

  /** Records a delivery; returns false if this occurrence/channel was already delivered. */
  async claimDelivery(data: {
    reminderId: string;
    userId: string;
    occurrenceAt: Date;
    channel: string;
    now: Date;
  }): Promise<boolean> {
    const rows = await this.db
      .insert(reminderLogs)
      .values({
        reminderId: data.reminderId,
        userId: data.userId,
        event: 'delivered',
        occurrenceAt: data.occurrenceAt,
        channel: data.channel,
        createdAt: data.now,
      })
      .onConflictDoNothing()
      .returning({ id: reminderLogs.id });
    return rows.length > 0;
  }

  async logsFor(reminderId: string, limit = 50): Promise<ReminderLogRow[]> {
    return this.db
      .select()
      .from(reminderLogs)
      .where(eq(reminderLogs.reminderId, reminderId))
      .orderBy(desc(reminderLogs.createdAt))
      .limit(limit);
  }
}
