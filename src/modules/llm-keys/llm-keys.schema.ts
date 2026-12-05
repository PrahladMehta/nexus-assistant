import { sql } from 'drizzle-orm';
import {
  boolean,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea } from '../../db/types.js';
import { BYOK_PROVIDERS } from '../agent/llm/byok.js';
import { users } from '../users/users.schema.js';

export const llmKeyProvider = pgEnum('llm_key_provider', BYOK_PROVIDERS);

/** A user's own API key for an LLM provider ("bring your own key"). */
export const userLlmKeys = pgTable(
  'user_llm_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: llmKeyProvider('provider').notNull(),
    /** AES-256-GCM ciphertext (see core/security/crypto.ts), bound to user + provider. */
    apiKeyEnc: bytea('api_key_enc').notNull(),
    keyVersion: text('key_version').notNull(),
    /** Last four characters, so the user can tell keys apart. Never the key itself. */
    keyHint: text('key_hint').notNull(),
    plannerModel: text('planner_model').notNull(),
    fastModel: text('fast_model').notNull(),
    /** The key Jarvis uses for this user; at most one per user. */
    active: boolean('active').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('user_llm_keys_user_provider_uq').on(t.userId, t.provider),
    uniqueIndex('user_llm_keys_one_active_uq')
      .on(t.userId)
      .where(sql`${t.active}`),
  ],
);

export type UserLlmKeyRow = typeof userLlmKeys.$inferSelect;
