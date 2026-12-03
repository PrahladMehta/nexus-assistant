import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import type { AgentConfig } from '../../config/env.js';
import type { Database, DbExecutor } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import { AppError, ConflictError, NotFoundError } from '../../core/errors/app-error.js';
import { buildPage, decodeCursor } from '../../core/http/pagination.js';
import { SYSTEM_CONTEXT, type RequestContext } from '../../core/http/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import type { ConversationsService } from '../conversations/conversations.service.js';
import { messages } from '../conversations/conversations.schema.js';
import type { OutboxService } from '../jobs/outbox.service.js';
import type { EventHandler } from '../jobs/jobs.types.js';
import {
  agentSteps,
  approvals,
  type AgentRunRow,
  type AgentStepRow,
  type ApprovalRow,
} from './agent.schema.js';
import { AgentRepository } from './agent.repository.js';
import { AGENT_CONTINUE_EVENT, type AgentRunner } from './runner.js';
import { withRunEvents, type RunEvent } from './run-events.js';

export interface ApprovalView {
  id: string;
  runId: string;
  toolName: string;
  kind: ApprovalRow['kind'];
  status: ApprovalRow['status'];
  actionSummary: string;
  args: Record<string, unknown>;
  riskLevel: string;
  /** Proposed after the run read untrusted external content — review carefully. */
  tainted: boolean;
  expiresAt: string;
  decidedAt: string | null;
  createdAt: string;
}

export interface RunView {
  id: string;
  status: AgentRunRow['status'];
  conversationId: string;
  input: string;
  message: string | null;
  result: Record<string, unknown> | null;
  error: { code: string; message: string } | null;
  pendingApprovals: ApprovalView[];
  steps: {
    key: string;
    round: number;
    tool: string | null;
    purpose: string | null;
    status: AgentStepRow['status'];
    error: { code: string; message: string } | null;
  }[];
  attempt: number;
  usage: AgentRunRow['llmUsage'];
  createdAt: string;
  completedAt: string | null;
}

export const StartRunBody = z.strictObject({
  message: z.string().trim().min(1).max(4000),
  conversationId: z.uuid().optional(),
  /** false = return immediately (202) and poll; default waits up to the inline budget. */
  wait: z.boolean().default(true),
});
export type StartRunBody = z.infer<typeof StartRunBody>;

export function toApprovalView(a: ApprovalRow): ApprovalView {
  return {
    id: a.id,
    runId: a.runId,
    toolName: a.toolName,
    kind: a.kind,
    status: a.status,
    actionSummary: a.actionSummary,
    args: a.args,
    riskLevel: a.riskLevel,
    tainted: a.tainted,
    expiresAt: a.expiresAt.toISOString(),
    decidedAt: a.decidedAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
  };
}

export class AgentService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly runner: AgentRunner,
    private readonly conversations: ConversationsService,
    private readonly outbox: OutboxService,
    private readonly config: AgentConfig,
  ) {}

  private get repo() {
    return new AgentRepository(this.db);
  }

  /**
   * Stores the user message and the run (queued) with a delayed safety-net continuation
   * event in one transaction, then drives the run inline within the request budget.
   */
  async start(
    userId: string,
    body: StartRunBody,
    idempotencyKey: string | null,
    ctx: RequestContext,
    live?: {
      /** The run exists (before the agent starts working on it). */
      onCreated?: (run: RunView) => void;
      /** Progress and streamed reply text while the run is driven inline. */
      onEvent?: (event: RunEvent) => void;
    },
  ): Promise<{ run: RunView; created: boolean }> {
    if (idempotencyKey) {
      const existing = await this.repo.findRunByIdempotencyKey(userId, idempotencyKey);
      if (existing) return { run: await this.view(existing), created: false };
    }
    const conversationId =
      body.conversationId ??
      (await this.conversations.create(userId, { title: body.message.slice(0, 80) })).id;
    if (body.conversationId) await this.conversations.get(userId, body.conversationId); // ownership → 404

    const now = this.clock.now();
    const { run, events } = await this.db.transaction(async (tx) => {
      const userMessage = await this.conversations.appendMessage(
        userId,
        conversationId,
        { role: 'user', content: body.message },
        tx,
      );
      const run = await new AgentRepository(tx).insertRun({
        userId,
        conversationId,
        userMessageId: userMessage.id,
        input: body.message,
        idempotencyKey,
        createdAt: now,
        updatedAt: now,
      });
      await tx.update(messages).set({ agentRunId: run.id }).where(eq(messages.id, userMessage.id));
      await new AuditService(tx).record(
        {
          userId,
          actorType: 'user',
          action: 'agent.run_started',
          resourceType: 'agent_run',
          resourceId: run.id,
          runId: run.id,
        },
        ctx,
      );
      // Safety net: if the inline drive below dies with the request, QStash picks it up.
      const safetyNet = new Date(now.getTime() + this.config.inlineBudgetMs + 15_000);
      const events = await this.outbox.enqueue(tx, [
        this.runner.continueEvent(run.id, 'start', safetyNet),
      ]);
      return { run, events };
    });
    await this.outbox.flush(events);
    live?.onCreated?.(await this.view(run));

    if (body.wait) {
      const drive = () => this.runner.drive(run.id, this.config.inlineBudgetMs);
      await (live?.onEvent ? withRunEvents(run.id, live.onEvent, drive) : drive());
    }
    return { run: await this.view((await this.repo.findRunById(run.id))!), created: true };
  }

  async get(userId: string, runId: string): Promise<RunView> {
    return this.view(await this.requireRun(userId, runId));
  }

  async trace(userId: string, runId: string) {
    const run = await this.requireRun(userId, runId);
    const [steps, calls, approvalRows] = await Promise.all([
      this.repo.stepsForRun(run.id),
      this.repo.toolCallsForRun(run.id),
      this.repo.approvalsForRun(run.id),
    ]);
    return {
      run: {
        id: run.id,
        status: run.status,
        input: run.input,
        attempt: run.attempt,
        planIteration: run.planIteration,
        toolCallCount: run.toolCallCount,
        tainted: run.tainted,
        activeMs: run.activeMs,
        usage: run.llmUsage,
        error: run.error,
        result: run.result,
        createdAt: run.createdAt.toISOString(),
        startedAt: run.startedAt?.toISOString() ?? null,
        completedAt: run.completedAt?.toISOString() ?? null,
      },
      steps: steps.map((s) => ({
        id: s.id,
        key: s.stepKey,
        round: s.planIteration + 1,
        kind: s.kind,
        tool: s.toolName,
        purpose: s.purpose,
        dependsOn: s.dependsOn,
        args: s.args,
        resolvedArgs: s.resolvedArgs,
        status: s.status,
        policyDecision: s.policyDecision,
        approvalId: s.approvalId,
        output: s.output,
        error: s.error,
        attempt: s.attempt,
        llm: s.llmMeta,
        startedAt: s.startedAt?.toISOString() ?? null,
        completedAt: s.completedAt?.toISOString() ?? null,
      })),
      toolCalls: calls.map((c) => ({
        id: c.id,
        stepId: c.stepId,
        tool: c.toolName,
        attempt: c.attempt,
        status: c.status,
        argsHash: c.argsHash,
        error: c.error,
        externalRef: c.externalRef,
        latencyMs: c.latencyMs,
        startedAt: c.startedAt.toISOString(),
      })),
      approvals: approvalRows.map(toApprovalView),
    };
  }

  /** Requests cancellation; finalises immediately if no invocation is currently driving the run. */
  async cancel(userId: string, runId: string, ctx: RequestContext): Promise<RunView> {
    const run = await this.requireRun(userId, runId);
    if (
      ['completed', 'partially_completed', 'failed', 'cancelled', 'timed_out'].includes(run.status)
    ) {
      throw new ConflictError(`Run is already ${run.status}`);
    }
    const now = this.clock.now();
    await this.repo.updateRun(run.id, { cancelRequestedAt: now, updatedAt: now });
    await new AuditService(this.db).record(
      {
        userId,
        actorType: 'user',
        action: 'agent.run_cancel_requested',
        resourceType: 'agent_run',
        resourceId: run.id,
        runId: run.id,
      },
      ctx,
    );
    await this.runner.drive(run.id, this.config.inlineBudgetMs, { includeAwaiting: true });
    return this.get(userId, runId);
  }

  /** Re-runs failed/skipped steps of a finished run. Succeeded steps (and their side effects) are kept. */
  async retry(userId: string, runId: string, ctx: RequestContext): Promise<RunView> {
    const run = await this.requireRun(userId, runId);
    if (!['failed', 'partially_completed', 'timed_out'].includes(run.status)) {
      throw new ConflictError(
        `Only failed, partially completed or timed-out runs can be retried (run is ${run.status})`,
      );
    }
    const now = this.clock.now();
    const events = await this.db.transaction(async (tx) => {
      const updated = await new AgentRepository(tx).updateRun(
        run.id,
        {
          status: 'queued',
          attempt: run.attempt + 1,
          error: null,
          result: null,
          activeMs: 0,
          cancelRequestedAt: null,
          completedAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        },
        { status: ['failed', 'partially_completed', 'timed_out'] },
      );
      if (!updated) throw new ConflictError('Run changed state; reload and try again');
      if (run.currentPlan) {
        await tx
          .update(agentSteps)
          .set({ status: 'pending', error: null, completedAt: null })
          .where(
            and(
              eq(agentSteps.runId, run.id),
              eq(agentSteps.planIteration, run.planIteration),
              eq(agentSteps.kind, 'tool'),
              inArray(agentSteps.status, ['failed', 'skipped', 'cancelled']),
            ),
          );
      }
      await new AuditService(tx).record(
        {
          userId,
          actorType: 'user',
          action: 'agent.run_retried',
          resourceType: 'agent_run',
          resourceId: run.id,
          runId: run.id,
          metadata: { attempt: run.attempt + 1 },
        },
        ctx,
      );
      return this.outbox.enqueue(tx, [
        this.runner.continueEvent(
          run.id,
          `retry:${run.attempt + 1}`,
          new Date(now.getTime() + this.config.inlineBudgetMs + 15_000),
        ),
      ]);
    });
    await this.outbox.flush(events);
    await this.runner.drive(run.id, this.config.inlineBudgetMs);
    return this.get(userId, runId);
  }

  // ── approvals ───────────────────────────────────────────────────
  async listApprovals(
    userId: string,
    query: { status: ApprovalRow['status']; limit: number; cursor?: string },
  ) {
    const rows = await this.repo.listApprovals(userId, {
      status: query.status,
      limit: query.limit,
      cursor: decodeCursor(query.cursor),
    });
    const page = buildPage(rows, query.limit, (r) => ({
      sortKey: r.createdAt.toISOString(),
      id: r.id,
    }));
    return { items: page.items.map(toApprovalView), nextCursor: page.nextCursor };
  }

  async decide(
    userId: string,
    approvalId: string,
    decision: 'approved' | 'rejected',
    reason: string | undefined,
    ctx: RequestContext,
  ): Promise<{ approval: ApprovalView; run: RunView }> {
    const now = this.clock.now();
    const result = await this.db.transaction(async (tx) => {
      const repo = new AgentRepository(tx);
      const approval = await repo.decideApproval(userId, approvalId, now, {
        status: decision,
        decisionReason: reason ?? null,
        decisionIp: ctx.ip,
        decisionUserAgent: ctx.userAgent,
      });
      if (!approval) return { approval: null };
      await repo.updateStep(
        approval.stepId,
        decision === 'approved'
          ? { status: 'pending' }
          : {
              status: 'skipped',
              error: { code: 'REJECTED_BY_USER', message: reason ?? 'You declined this action' },
              completedAt: now,
            },
        ['awaiting_approval'],
      );
      await repo.updateRun(
        approval.runId,
        { status: 'queued', updatedAt: now },
        { status: ['awaiting_approval'] },
      );
      await new AuditService(tx).record(
        {
          userId,
          actorType: 'user',
          action: decision === 'approved' ? 'approval.approved' : 'approval.rejected',
          resourceType: 'approval',
          resourceId: approval.id,
          runId: approval.runId,
          approvalId: approval.id,
          metadata: {
            tool: approval.toolName,
            argsHash: approval.argsHash,
            reason: reason ?? null,
          },
        },
        ctx,
      );
      const events = await this.outbox.enqueue(tx, [
        this.runner.continueEvent(approval.runId, `approval:${approval.id}`),
      ]);
      return { approval, events };
    });

    if (!result.approval) {
      const existing = await this.repo.findApproval(userId, approvalId);
      if (!existing) throw new NotFoundError('Approval');
      if (existing.status === 'pending' && existing.expiresAt <= now) {
        await this.expireApproval(existing);
        throw new AppError('APPROVAL_EXPIRED', 'This approval request has expired');
      }
      throw new ConflictError(`Approval is already ${existing.status}`);
    }
    await this.outbox.flush(result.events);
    await this.runner.drive(result.approval.runId, this.config.inlineBudgetMs);
    return {
      approval: toApprovalView((await this.repo.findApprovalById(approvalId))!),
      run: await this.get(userId, result.approval.runId),
    };
  }

  private async expireApproval(approval: ApprovalRow): Promise<void> {
    const now = this.clock.now();
    const events = await this.db.transaction(async (tx) => {
      const [expired] = await tx
        .update(approvals)
        .set({ status: 'expired', updatedAt: now })
        .where(and(eq(approvals.id, approval.id), eq(approvals.status, 'pending')))
        .returning();
      return expired ? this.applyExpiry(tx, expired, now) : [];
    });
    await this.outbox.flush(events);
  }

  /** After an approval expired: skip its step and let the run continue to a final answer. */
  private async applyExpiry(tx: DbExecutor, approval: ApprovalRow, now: Date) {
    const repo = new AgentRepository(tx);
    await repo.updateStep(
      approval.stepId,
      {
        status: 'skipped',
        error: { code: 'APPROVAL_EXPIRED', message: 'The approval request expired' },
        completedAt: now,
      },
      ['awaiting_approval'],
    );
    const run = await repo.updateRun(
      approval.runId,
      { status: 'queued', updatedAt: now },
      { status: ['awaiting_approval'] },
    );
    await new AuditService(tx).record(
      {
        userId: approval.userId,
        actorType: 'system',
        action: 'approval.expired',
        resourceType: 'approval',
        resourceId: approval.id,
        runId: approval.runId,
        approvalId: approval.id,
      },
      SYSTEM_CONTEXT,
    );
    return run
      ? this.outbox.enqueue(tx, [
          this.runner.continueEvent(approval.runId, `expired:${approval.id}`),
        ])
      : [];
  }

  // ── background ─────────────────────────────────────────────────
  continueHandler(): EventHandler<typeof ContinuePayload> {
    return {
      eventType: AGENT_CONTINUE_EVENT,
      payload: ContinuePayload,
      timeoutMs: this.config.continuationBudgetMs + 60_000,
      handle: async ({ runId }) => {
        await this.runner.drive(runId, this.config.continuationBudgetMs);
      },
    };
  }

  /** Reconciliation extension: expire stale approvals and revive runs whose driver died. */
  async reconcile(): Promise<{ approvalsExpired: number; runsRequeued: number }> {
    const now = this.clock.now();
    const expired = await this.repo.expireApprovals(now, 200);
    for (const a of expired) {
      const events = await this.db.transaction((tx) => this.applyExpiry(tx, a, now));
      await this.outbox.flush(events);
    }

    const stuck = await this.repo.findStuckRuns(now, new Date(now.getTime() - 2 * 60_000), 100);
    const bucket = Math.floor(now.getTime() / (5 * 60_000));
    const events = await this.db.transaction(async (tx) =>
      this.outbox.enqueue(
        tx,
        stuck.map((r) => this.runner.continueEvent(r.id, `reconcile:${bucket}`)),
      ),
    );
    await this.outbox.flush(events);
    if (stuck.length)
      this.logger.warn({ runs: stuck.map((r) => r.id) }, 'requeued stuck agent runs');
    return { approvalsExpired: expired.length, runsRequeued: events.length };
  }

  // ── helpers ────────────────────────────────────────────────────
  private async requireRun(userId: string, runId: string): Promise<AgentRunRow> {
    const run = await this.repo.findRun(userId, runId);
    if (!run) throw new NotFoundError('Agent run');
    return run;
  }

  private async view(run: AgentRunRow): Promise<RunView> {
    const [steps, approvalRows] = await Promise.all([
      this.repo.stepsForRun(run.id),
      this.repo.approvalsForRun(run.id),
    ]);
    let message: string | null = null;
    if (run.finalMessageId) {
      const [m] = await this.db
        .select({ content: messages.content })
        .from(messages)
        .where(eq(messages.id, run.finalMessageId))
        .limit(1);
      message = m?.content ?? null;
    }
    return {
      id: run.id,
      status: run.status,
      conversationId: run.conversationId,
      input: run.input,
      message,
      result: run.result ?? null,
      error: run.error ?? null,
      pendingApprovals: approvalRows.filter((a) => a.status === 'pending').map(toApprovalView),
      steps: steps
        .filter((s) => s.kind === 'tool')
        .map((s) => ({
          key: s.stepKey,
          round: s.planIteration + 1,
          tool: s.toolName,
          purpose: s.purpose,
          status: s.status,
          error: s.error ? { code: s.error.code, message: s.error.message } : null,
        })),
      attempt: run.attempt,
      usage: run.llmUsage,
      createdAt: run.createdAt.toISOString(),
      completedAt: run.completedAt?.toISOString() ?? null,
    };
  }
}

const ContinuePayload = z.object({ runId: z.uuid() });
