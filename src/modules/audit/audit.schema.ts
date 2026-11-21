import { index, inet, jsonb, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';

export const auditActorType = pgEnum('audit_actor_type', ['user', 'agent', 'system']);

/** Append-only. The production DB role should only have INSERT/SELECT on this table. */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    actorType: auditActorType('actor_type').notNull(),
    actorId: text('actor_id'),
    action: text('action').notNull(),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    runId: uuid('run_id'),
    approvalId: uuid('approval_id'),
    requestId: text('request_id'),
    ip: inet('ip'),
    userAgent: text('user_agent'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('audit_logs_user_created_idx').on(t.userId, t.createdAt.desc()),
    index('audit_logs_resource_idx').on(t.resourceType, t.resourceId),
  ],
);

export type AuditLogRow = typeof auditLogs.$inferSelect;
