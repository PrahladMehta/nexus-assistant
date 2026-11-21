import { sql } from 'drizzle-orm';
import {
  char,
  check,
  date,
  index,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';
import { agentRuns } from '../agent/agent.schema.js';

/** user_id NULL = built-in category shared by everyone (seeded by migration 0006). */
export const expenseCategories = pgTable(
  'expense_categories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('expense_categories_user_slug_uq').on(t.userId, t.slug).nullsNotDistinct()],
);

export const expenseSource = pgEnum('expense_source', ['api', 'agent', 'import']);

export const expenses = pgTable(
  'expenses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => expenseCategories.id, { onDelete: 'restrict' }),
    /** NUMERIC — read as a string, handled in code as integer minor units. */
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    currency: char('currency', { length: 3 }).notNull(),
    description: text('description').notNull(),
    merchant: text('merchant'),
    paymentMethod: text('payment_method'),
    notes: text('notes'),
    tags: text('tags').array().notNull().default([]),
    spentAt: timestamp('spent_at', { withTimezone: true }).notNull(),
    /** Local calendar date in the user's time zone when recorded — monthly grouping never drifts. */
    spentOn: date('spent_on').notNull(),
    source: expenseSource('source').notNull().default('api'),
    agentRunId: uuid('agent_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    idempotencyKey: text('idempotency_key'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('expenses_amount_positive', sql`${t.amount} > 0`),
    index('expenses_user_spent_on_idx')
      .on(t.userId, t.spentOn.desc())
      .where(sql`${t.deletedAt} IS NULL`),
    index('expenses_user_spent_at_idx')
      .on(t.userId, t.spentAt.desc(), t.id.desc())
      .where(sql`${t.deletedAt} IS NULL`),
    index('expenses_user_category_idx').on(t.userId, t.categoryId),
    uniqueIndex('expenses_user_idempotency_uq')
      .on(t.userId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
  ],
);

export type ExpenseRow = typeof expenses.$inferSelect;
export type ExpenseCategoryRow = typeof expenseCategories.$inferSelect;
