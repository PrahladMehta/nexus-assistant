import type { z } from 'zod';
import type { Clock } from '../../../core/time/clock.js';
import type { Logger } from '../../../core/logging/logger.js';
import type { RequestContext } from '../../../core/http/request-context.js';
import type { ConversationsService } from '../../conversations/conversations.service.js';
import type { ExpensesService } from '../../expenses/expenses.service.js';
import type { RemindersService } from '../../reminders/reminders.service.js';
import type { NotionService } from '../../notion/notion.service.js';
import type { WebReader } from '../../web/web-reader.js';
import type { GmailService } from '../../gmail/gmail.service.js';
import type { CalendarService } from '../../calendar/calendar.service.js';
import type { KnowledgeService, MemoryService } from '../../memory/memory.service.js';
import type { UserSettings } from '../../settings/settings.types.js';
import type { LlmClient } from '../llm/client.js';

export type RiskLevel = 'read' | 'low' | 'medium' | 'high';

/** auto = run without asking; confirm = user confirms; approve = explicit approval of exact args. */
export type ApprovalMode = 'auto' | 'confirm' | 'approve';

export const APPROVAL_STRICTNESS: Record<ApprovalMode, number> = {
  auto: 0,
  confirm: 1,
  approve: 2,
};

export type IntegrationProvider = 'notion' | 'google';

/** Domain services a tool may call. Tools never touch repositories directly. */
export interface ToolServices {
  conversations: ConversationsService;
  expenses: ExpensesService;
  reminders: RemindersService;
  notion: NotionService;
  web: WebReader;
  gmail: GmailService;
  calendar: CalendarService;
  memory: MemoryService;
  knowledge: KnowledgeService;
}

export interface ToolContext {
  userId: string;
  runId: string;
  stepId: string;
  /** Stable per (run, plan iteration, step) across retries — pass to external APIs. */
  idempotencyKey: string;
  /** 1-based call number for this step's idempotency key (retries and run retries increase it). */
  attempt: number;
  signal: AbortSignal;
  clock: Clock;
  logger: Logger;
  settings: UserSettings;
  services: ToolServices;
  /** Audit context for writes made by the agent (request id = run id). */
  requestContext: RequestContext;
  /** For tools that summarise/extract untrusted content (quarantined: no tools). */
  llm: LlmClient;
}

export interface PolicyContext {
  settings: UserSettings;
  now: Date;
}

export interface ToolVerification {
  ok: boolean;
  message?: string;
}

export interface ToolDefinition<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  /** Namespaced, e.g. `expenses.add`. */
  name: string;
  /** Shown to the planner. Say what it does, when to use it, and what it returns. */
  description: string;
  input: I;
  output: O;
  risk: RiskLevel;
  permission: string;
  approval: ApprovalMode | ((args: z.output<I>, ctx: PolicyContext) => ApprovalMode);
  /** May a user setting lower the approval mode below the default? */
  relaxable?: boolean;
  requiresIntegration?: IntegrationProvider;
  sideEffect: 'none' | 'internal' | 'external';
  /** Sends data to third parties (email, invites). Escalated to approval in tainted runs. */
  crossesTrustBoundary?: boolean;
  /** Returns untrusted external content (web pages, emails). Marks the run tainted. */
  ingestsUntrustedContent?: boolean;
  /** Writes that shape future runs (memories): confirm if the run read untrusted content. */
  confirmIfTainted?: boolean;
  /** Safe to call again with the same arguments after an unclear failure. */
  idempotent: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
  /** Volume guard: at most this many successful calls of this tool per run (e.g. emails sent). */
  maxCallsPerRun?: number;
  handler(args: z.output<I>, ctx: ToolContext): Promise<z.output<O>>;
  /** Post-execution check (e.g. read back the created row). */
  verify?(args: z.output<I>, output: z.output<O>, ctx: ToolContext): Promise<ToolVerification>;
  /** One-line human description of the action, shown in approval requests. */
  describeAction?(args: z.output<I>, ctx: ToolContext): string | Promise<string>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<z.ZodType<any>, z.ZodType<any>>;

export type ToolErrorKind = 'retryable' | 'non_retryable' | 'unknown_outcome';

/**
 * Tools throw this to classify failures. Anything else thrown by a handler is treated as
 * non-retryable (a bug or a validation problem), except aborts/timeouts.
 */
export class ToolError extends Error {
  constructor(
    readonly kind: ToolErrorKind,
    readonly code: string,
    message: string,
    options?: { cause?: unknown; externalRef?: string },
  ) {
    super(message, options);
    this.name = 'ToolError';
    this.externalRef = options?.externalRef;
  }
  readonly externalRef?: string;
}
