import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import type { Cursor } from '../../core/http/pagination.js';
import {
  agentRuns,
  agentSteps,
  approvals,
  toolCalls,
  type AgentRunRow,
  type AgentStepRow,
  type ApprovalRow,
  type ToolCallRow,
} from './agent.schema.js';

type RunPatch = Partial<Omit<typeof agentRuns.$inferInsert, 'id' | 'userId'>>;
type StepPatch = Partial<Omit<typeof agentSteps.$inferInsert, 'id' | 'runId'>>;

export class AgentRepository {
  constructor(private readonly db: DbExecutor) {}

  // ── runs ────────────────────────────────────────────────────────
  async insertRun(data: typeof agentRuns.$inferInsert): Promise<AgentRunRow> {
    const [row] = await this.db.insert(agentRuns).values(data).returning();
    if (!row) throw new Error('Failed to insert agent run');
    return row;
  }

  async findRun(userId: string, id: string): Promise<AgentRunRow | undefined> {
    const [row] = await this.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, id), eq(agentRuns.userId, userId)))
      .limit(1);
    return row;
  }

  async findRunById(id: string): Promise<AgentRunRow | undefined> {
    const [row] = await this.db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    return row;
  }

  async findRunByIdempotencyKey(userId: string, key: string): Promise<AgentRunRow | undefined> {
    const [row] = await this.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.userId, userId), eq(agentRuns.idempotencyKey, key)))
      .limit(1);
    return row;
  }

  /**
   * Takes the single-executor lease if the run is drivable and nobody holds a live lease.
   * `includeAwaiting` lets cancellation finalise a run that is waiting for approval.
   */
  async acquireLease(
    id: string,
    owner: string,
    now: Date,
    leaseMs: number,
    includeAwaiting = false,
  ): Promise<AgentRunRow | undefined> {
    const statuses = [
      'queued',
      'planning',
      'running',
      ...(includeAwaiting ? ['awaiting_approval' as const] : []),
    ] as const;
    const [row] = await this.db
      .update(agentRuns)
      .set({ leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + leaseMs), updatedAt: now })
      .where(
        and(
          eq(agentRuns.id, id),
          inArray(agentRuns.status, [...statuses]),
          or(isNull(agentRuns.leaseOwner), lt(agentRuns.leaseExpiresAt, now)),
        ),
      )
      .returning();
    return row;
  }

  /** Updates a run only while `owner` holds its lease. Returns undefined if the lease was lost. */
  async updateLeased(id: string, owner: string, patch: RunPatch): Promise<AgentRunRow | undefined> {
    const [row] = await this.db
      .update(agentRuns)
      .set(patch)
      .where(and(eq(agentRuns.id, id), eq(agentRuns.leaseOwner, owner)))
      .returning();
    return row;
  }

  async updateRun(
    id: string,
    patch: RunPatch,
    where?: { status?: AgentRunRow['status'][] },
  ): Promise<AgentRunRow | undefined> {
    const conditions = [eq(agentRuns.id, id)];
    if (where?.status) conditions.push(inArray(agentRuns.status, where.status));
    const [row] = await this.db
      .update(agentRuns)
      .set(patch)
      .where(and(...conditions))
      .returning();
    return row;
  }

  /** Atomically reserves one tool call against the run's budget. */
  async reserveToolCall(id: string, max: number, now: Date): Promise<boolean> {
    const rows = await this.db
      .update(agentRuns)
      .set({ toolCallCount: sql`${agentRuns.toolCallCount} + 1`, updatedAt: now })
      .where(and(eq(agentRuns.id, id), lt(agentRuns.toolCallCount, max)))
      .returning({ id: agentRuns.id });
    return rows.length > 0;
  }

  async findStuckRuns(now: Date, idleBefore: Date, limit: number): Promise<AgentRunRow[]> {
    return this.db
      .select()
      .from(agentRuns)
      .where(
        and(
          inArray(agentRuns.status, ['queued', 'planning', 'running']),
          or(isNull(agentRuns.leaseOwner), lt(agentRuns.leaseExpiresAt, now)),
          lt(agentRuns.updatedAt, idleBefore),
        ),
      )
      .limit(limit);
  }

  // ── steps ───────────────────────────────────────────────────────
  async insertSteps(rows: (typeof agentSteps.$inferInsert)[]): Promise<AgentStepRow[]> {
    if (!rows.length) return [];
    return this.db.insert(agentSteps).values(rows).returning();
  }

  async upsertStep(row: typeof agentSteps.$inferInsert): Promise<AgentStepRow> {
    const [step] = await this.db
      .insert(agentSteps)
      .values(row)
      .onConflictDoUpdate({
        target: [agentSteps.runId, agentSteps.planIteration, agentSteps.stepKey],
        set: {
          output: row.output,
          llmMeta: row.llmMeta,
          status: row.status,
          error: row.error,
          completedAt: row.completedAt,
        },
      })
      .returning();
    return step!;
  }

  async stepsForRun(runId: string): Promise<AgentStepRow[]> {
    return (
      this.db
        .select()
        .from(agentSteps)
        .where(eq(agentSteps.runId, runId))
        // Enum order: plan → tool → respond within each planning round.
        .orderBy(
          asc(agentSteps.planIteration),
          asc(agentSteps.kind),
          asc(agentSteps.createdAt),
          asc(agentSteps.stepKey),
        )
    );
  }

  async findStep(id: string): Promise<AgentStepRow | undefined> {
    const [row] = await this.db.select().from(agentSteps).where(eq(agentSteps.id, id)).limit(1);
    return row;
  }

  async updateStep(
    id: string,
    patch: StepPatch,
    expectStatus?: AgentStepRow['status'][],
  ): Promise<AgentStepRow | undefined> {
    const conditions = [eq(agentSteps.id, id)];
    if (expectStatus) conditions.push(inArray(agentSteps.status, expectStatus));
    const [row] = await this.db
      .update(agentSteps)
      .set(patch)
      .where(and(...conditions))
      .returning();
    return row;
  }

  // ── tool calls ──────────────────────────────────────────────────
  async insertToolCall(row: typeof toolCalls.$inferInsert): Promise<ToolCallRow> {
    const [call] = await this.db.insert(toolCalls).values(row).returning();
    return call!;
  }

  async updateToolCall(id: string, patch: Partial<typeof toolCalls.$inferInsert>): Promise<void> {
    await this.db.update(toolCalls).set(patch).where(eq(toolCalls.id, id));
  }

  async toolCallsForKey(key: string): Promise<ToolCallRow[]> {
    return this.db
      .select()
      .from(toolCalls)
      .where(eq(toolCalls.idempotencyKey, key))
      .orderBy(asc(toolCalls.attempt));
  }

  async toolCallsForRun(runId: string): Promise<ToolCallRow[]> {
    return this.db
      .select()
      .from(toolCalls)
      .where(eq(toolCalls.runId, runId))
      .orderBy(asc(toolCalls.startedAt));
  }

  // ── approvals ───────────────────────────────────────────────────
  async insertApproval(row: typeof approvals.$inferInsert): Promise<ApprovalRow> {
    const [approval] = await this.db.insert(approvals).values(row).returning();
    return approval!;
  }

  async findApproval(userId: string, id: string): Promise<ApprovalRow | undefined> {
    const [row] = await this.db
      .select()
      .from(approvals)
      .where(and(eq(approvals.id, id), eq(approvals.userId, userId)))
      .limit(1);
    return row;
  }

  async findApprovalById(id: string): Promise<ApprovalRow | undefined> {
    const [row] = await this.db.select().from(approvals).where(eq(approvals.id, id)).limit(1);
    return row;
  }

  async approvalsForRun(runId: string): Promise<ApprovalRow[]> {
    return this.db
      .select()
      .from(approvals)
      .where(eq(approvals.runId, runId))
      .orderBy(asc(approvals.createdAt));
  }

  async listApprovals(
    userId: string,
    opts: { status: ApprovalRow['status']; limit: number; cursor: Cursor | null },
  ): Promise<ApprovalRow[]> {
    const conditions = [eq(approvals.userId, userId), eq(approvals.status, opts.status)];
    if (opts.cursor) {
      const ts = new Date(opts.cursor.sortKey);
      conditions.push(
        or(
          lt(approvals.createdAt, ts),
          and(eq(approvals.createdAt, ts), lt(approvals.id, opts.cursor.id)),
        )!,
      );
    }
    return this.db
      .select()
      .from(approvals)
      .where(and(...conditions))
      .orderBy(desc(approvals.createdAt), desc(approvals.id))
      .limit(opts.limit + 1);
  }

  /** Conditional decision: only a pending, unexpired approval of this user can be decided. */
  async decideApproval(
    userId: string,
    id: string,
    now: Date,
    patch: Pick<
      typeof approvals.$inferInsert,
      'status' | 'decisionReason' | 'decisionIp' | 'decisionUserAgent'
    >,
  ): Promise<ApprovalRow | undefined> {
    const [row] = await this.db
      .update(approvals)
      .set({ ...patch, decidedAt: now, decidedBy: userId, updatedAt: now })
      .where(
        and(
          eq(approvals.id, id),
          eq(approvals.userId, userId),
          eq(approvals.status, 'pending'),
          sql`${approvals.expiresAt} > ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning();
    return row;
  }

  async expireApprovals(now: Date, limit: number): Promise<ApprovalRow[]> {
    const due = await this.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(and(eq(approvals.status, 'pending'), lt(approvals.expiresAt, now)))
      .limit(limit);
    if (!due.length) return [];
    return this.db
      .update(approvals)
      .set({ status: 'expired', updatedAt: now })
      .where(
        and(
          inArray(
            approvals.id,
            due.map((d) => d.id),
          ),
          eq(approvals.status, 'pending'),
        ),
      )
      .returning();
  }

  async cancelPendingApprovals(runId: string, now: Date): Promise<ApprovalRow[]> {
    return this.db
      .update(approvals)
      .set({ status: 'cancelled', updatedAt: now })
      .where(and(eq(approvals.runId, runId), eq(approvals.status, 'pending')))
      .returning();
  }
}
