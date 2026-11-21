import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';
import { agentRuns } from '../agent/agent.schema.js';

/** Repeat rule, evaluated in the reminder's time zone from the first occurrence (no drift). */
export interface Recurrence {
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval: number;
  /** Weekly only: ISO weekdays 1 (Mon) … 7 (Sun). Defaults to the first occurrence's weekday. */
  byWeekday?: number[];
  /** Last local date (inclusive) on which an occurrence may fall. */
  until?: string;
  /** Total number of occurrences. */
  count?: number;
}

export const reminderStatus = pgEnum('reminder_status', [
  'scheduled', // waiting for the next occurrence
  'delivered', // one-off reminder that has fired
  'completed', // recurring reminder whose series ended
  'cancelled',
]);

export const reminders = pgTable(
  'reminders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    notes: text('notes'),
    /** Next (or only) occurrence. */
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    /** First occurrence — recurrence is computed from here so monthly/DST never drifts. */
    anchorAt: timestamp('anchor_at', { withTimezone: true }).notNull(),
    timezone: text('timezone').notNull(),
    recurrence: jsonb('recurrence').$type<Recurrence>(),
    occurrenceCount: integer('occurrence_count').notNull().default(0),
    status: reminderStatus('status').notNull().default('scheduled'),
    channels: text('channels').array().notNull().default(['in_app']),
    lastDeliveredAt: timestamp('last_delivered_at', { withTimezone: true }),
    createdByRunId: uuid('created_by_run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    idempotencyKey: text('idempotency_key'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('reminders_user_due_idx').on(t.userId, t.dueAt, t.id),
    index('reminders_scheduled_idx')
      .on(t.dueAt)
      .where(sql`${t.status} = 'scheduled'`),
    uniqueIndex('reminders_user_idempotency_uq')
      .on(t.userId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
  ],
);

export const reminderLogEvent = pgEnum('reminder_log_event', [
  'created',
  'updated',
  'rescheduled',
  'cancelled',
  'delivered',
  'delivery_failed',
  'skipped_stale',
  'completed',
]);

export const reminderLogs = pgTable(
  'reminder_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    reminderId: uuid('reminder_id')
      .notNull()
      .references(() => reminders.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    event: reminderLogEvent('event').notNull(),
    occurrenceAt: timestamp('occurrence_at', { withTimezone: true }),
    channel: text('channel'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('reminder_logs_reminder_idx').on(t.reminderId, t.createdAt),
    // Exactly-once delivery per occurrence and channel, enforced by the database.
    uniqueIndex('reminder_logs_delivered_uq')
      .on(t.reminderId, t.occurrenceAt, t.channel)
      .where(sql`${t.event} = 'delivered'`),
  ],
);

export type ReminderRow = typeof reminders.$inferSelect;
export type ReminderLogRow = typeof reminderLogs.$inferSelect;
