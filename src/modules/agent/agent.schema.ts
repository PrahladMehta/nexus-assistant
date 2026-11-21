import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';
import { conversations, messages } from '../conversations/conversations.schema.js';

export const agentRunStatus = pgEnum('agent_run_status', [
  'queued',
  'planning',
  'running',
  'awaiting_approval',
  'completed',
  'partially_completed',
  'failed',
  'cancelled',
  'timed_out',
]);

export const TERMINAL_RUN_STATUSES = [
  'completed',
  'partially_completed',
  'failed',
  'cancelled',
  'timed_out',
] as const;

export interface LlmUsageTotals {
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export interface StoredPlan {
  intent: string;
  action: 'execute' | 'respond' | 'clarify';
  message?: string;
  replanAfter: boolean;
  steps: {
    id: string;
    tool: string;
    purpose: string;
    args: Record<string, unknown>;
    dependsOn: string[];
  }[];
}

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    userMessageId: uuid('user_message_id').references(() => messages.id, { onDelete: 'set null' }),
    status: agentRunStatus('status').notNull().default('queued'),
    input: text('input').notNull(),
    currentPlan: jsonb('current_plan').$type<StoredPlan>(),
    planIteration: integer('plan_iteration').notNull().default(0),
    toolCallCount: integer('tool_call_count').notNull().default(0),
    attempt: integer('attempt').notNull().default(1),
    /** Set once the run has read untrusted external content (prompt-injection escalation). */
    tainted: boolean('tainted').notNull().default(false),
    result: jsonb('result').$type<Record<string, unknown>>(),
    error: jsonb('error').$type<{ code: string; message: string }>(),
    finalMessageId: uuid('final_message_id'),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    /** Execution time consumed (excludes time spent waiting for approvals). */
    activeMs: integer('active_ms').notNull().default(0),
    llmUsage: jsonb('llm_usage')
      .$type<LlmUsageTotals>()
      .notNull()
      .default({ inputTokens: 0, outputTokens: 0, calls: 0 }),
    idempotencyKey: text('idempotency_key'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('agent_runs_user_created_idx').on(t.userId, t.createdAt.desc()),
    index('agent_runs_active_idx')
      .on(t.status, t.updatedAt)
      .where(sql`${t.status} IN ('queued', 'planning', 'running', 'awaiting_approval')`),
    uniqueIndex('agent_runs_user_idempotency_uq')
      .on(t.userId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
  ],
);

export const agentStepKind = pgEnum('agent_step_kind', ['plan', 'tool', 'respond']);
export const agentStepStatus = pgEnum('agent_step_status', [
  'pending',
  'running',
  'awaiting_approval',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
]);

export interface StepError {
  code: string;
  message: string;
  retryable?: boolean;
  details?: unknown;
}

export const agentSteps = pgTable(
  'agent_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    planIteration: integer('plan_iteration').notNull(),
    stepKey: text('step_key').notNull(),
    kind: agentStepKind('kind').notNull(),
    toolName: text('tool_name'),
    purpose: text('purpose'),
    dependsOn: text('depends_on').array().notNull().default([]),
    args: jsonb('args').$type<Record<string, unknown>>(),
    resolvedArgs: jsonb('resolved_args').$type<Record<string, unknown>>(),
    status: agentStepStatus('status').notNull().default('pending'),
    policyDecision: text('policy_decision'),
    approvalId: uuid('approval_id'),
    output: jsonb('output').$type<unknown>(),
    error: jsonb('error').$type<StepError>(),
    attempt: integer('attempt').notNull().default(0),
    llmMeta: jsonb('llm_meta').$type<Record<string, unknown>>(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('agent_steps_run_iteration_key_uq').on(t.runId, t.planIteration, t.stepKey),
    index('agent_steps_run_idx').on(t.runId, t.createdAt),
  ],
);

export const toolCallStatus = pgEnum('tool_call_status', [
  'running',
  'succeeded',
  'failed',
  'unknown_outcome',
]);

export const toolCalls = pgTable(
  'tool_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    stepId: uuid('step_id')
      .notNull()
      .references(() => agentSteps.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    toolName: text('tool_name').notNull(),
    args: jsonb('args').$type<Record<string, unknown>>().notNull(),
    argsHash: text('args_hash').notNull(),
    /** Stable per (run, plan iteration, step) across attempts and run retries. */
    idempotencyKey: text('idempotency_key').notNull(),
    attempt: integer('attempt').notNull(),
    status: toolCallStatus('status').notNull().default('running'),
    output: jsonb('output').$type<unknown>(),
    error: jsonb('error').$type<StepError>(),
    externalRef: text('external_ref'),
    latencyMs: integer('latency_ms'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    unique('tool_calls_key_attempt_uq').on(t.idempotencyKey, t.attempt),
    index('tool_calls_run_idx').on(t.runId),
  ],
);

export const approvalKind = pgEnum('approval_kind', ['confirmation', 'approval']);
export const approvalStatus = pgEnum('approval_status', [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
]);

export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    stepId: uuid('step_id')
      .notNull()
      .references(() => agentSteps.id, { onDelete: 'cascade' }),
    toolName: text('tool_name').notNull(),
    kind: approvalKind('kind').notNull(),
    status: approvalStatus('status').notNull().default('pending'),
    actionSummary: text('action_summary').notNull(),
    args: jsonb('args').$type<Record<string, unknown>>().notNull(),
    /** The executor only runs the step if its arguments still hash to this value. */
    argsHash: text('args_hash').notNull(),
    riskLevel: text('risk_level').notNull(),
    tainted: boolean('tainted').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedBy: uuid('decided_by'),
    decisionReason: text('decision_reason'),
    decisionIp: inet('decision_ip'),
    decisionUserAgent: text('decision_user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('approvals_user_pending_idx')
      .on(t.userId, t.createdAt.desc())
      .where(sql`${t.status} = 'pending'`),
    index('approvals_run_idx').on(t.runId),
  ],
);

export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentStepRow = typeof agentSteps.$inferSelect;
export type ToolCallRow = typeof toolCalls.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;
