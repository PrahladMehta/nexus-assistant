import { boolean, char, jsonb, pgTable, text, time, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';

export const userSettings = pgTable('user_settings', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  timezone: text('timezone').notNull().default('UTC'),
  locale: text('locale').notNull().default('en-IN'),
  defaultCurrency: char('default_currency', { length: 3 }).notNull().default('INR'),
  digestEnabled: boolean('digest_enabled').notNull().default(false),
  digestLocalTime: time('digest_local_time').notNull().default('08:00'),
  digestChannels: text('digest_channels').array().notNull().default(['in_app']),
  /** Per-tool approval overrides; validated and used from Phase 4. */
  policyOverrides: jsonb('policy_overrides').$type<Record<string, unknown>>().notNull().default({}),
  /** LLM preferences; validated and used from Phase 2. */
  llmPreferences: jsonb('llm_preferences').$type<Record<string, unknown>>().notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type UserSettingsRow = typeof userSettings.$inferSelect;
