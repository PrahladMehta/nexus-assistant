import { index, jsonb, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { bytea } from '../../db/types.js';
import { users } from '../users/users.schema.js';

export const integrationProvider = pgEnum('integration_provider', ['notion', 'google']);
export const integrationStatus = pgEnum('integration_status', ['active', 'revoked', 'error']);

export interface IntegrationMetadata {
  workspaceName?: string;
  workspaceId?: string;
  /** Notion: where new pages go when no parent is given. */
  defaultParentPageId?: string;
  /** Notion: the only page (and its descendants) Jarvis may read or write. */
  rootPageId?: string;
  /** Notion: the root page's title, for display (null until known). */
  rootPageTitle?: string | null;
  [key: string]: unknown;
}

export const integrations = pgTable(
  'integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: integrationProvider('provider').notNull(),
    status: integrationStatus('status').notNull().default('active'),
    scopes: text('scopes').array().notNull().default([]),
    externalAccountId: text('external_account_id'),
    externalAccountLabel: text('external_account_label'),
    /** AES-256-GCM ciphertexts (see core/security/crypto.ts); NULL once revoked. */
    accessTokenEnc: bytea('access_token_enc'),
    refreshTokenEnc: bytea('refresh_token_enc'),
    tokenKeyVersion: text('token_key_version'),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true }),
    metadata: jsonb('metadata').$type<IntegrationMetadata>().notNull().default({}),
    lastError: jsonb('last_error').$type<{ message: string; at: string }>(),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
    lastRefreshedAt: timestamp('last_refreshed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('integrations_user_provider_uq').on(t.userId, t.provider)],
);

/** One-time OAuth `state` (stored hashed) bound to the user who started the flow. */
export const oauthStates = pgTable(
  'oauth_states',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: integrationProvider('provider').notNull(),
    stateHash: bytea('state_hash').notNull().unique(),
    codeVerifierEnc: bytea('code_verifier_enc'),
    keyVersion: text('key_version'),
    returnTo: text('return_to'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('oauth_states_expires_idx').on(t.expiresAt)],
);

export type IntegrationRow = typeof integrations.$inferSelect;
export type OAuthStateRow = typeof oauthStates.$inferSelect;
