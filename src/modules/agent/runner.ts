import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentConfig } from '../../config/env.js';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import { SYSTEM_CONTEXT } from '../../core/http/request-context.js';
import { AuditService } from '../audit/audit.service.js';
import type { ConversationsService } from '../conversations/conversations.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import type { UserSettings } from '../settings/settings.types.js';
import type { OutboxService } from '../jobs/outbox.service.js';
import type { NewOutboxEvent } from '../jobs/jobs.types.js';
import {
  type AgentRunRow,
  type AgentStepRow,
  type LlmUsageTotals,
  type StepError,
  type StoredPlan,
} from './agent.schema.js';
import { AgentRepository } from './agent.repository.js';
import { buildPlanningMessages, buildResponseMessages } from './context/context-manager.js';
import type { LlmClient, LlmResult } from './llm/client.js';
import { LlmError } from './llm/errors.js';
import {
  PlanSchema,
  RefResolutionError,
  hashArgs,
  resolveRefs,
  toolIdempotencyKey,
  validatePlan,
  type Plan,
} from './planning/plan.js';
import { evaluatePolicy } from './policy/policy-engine.js';
import type { ToolRegistry } from './tools/registry.js';
import {
  ToolError,
  type AnyTool,
  type IntegrationProvider,
  type ToolContext,
  type ToolServices,
} from './tools/types.js';
import { AppError } from '../../core/errors/app-error.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withObs } from '../../core/observability/context.js';
import { LlmKeyRequiredError } from '../llm-keys/llm-keys.service.js';
import { withSpan } from '../../core/observability/tracing.js';
import { emitRunEvent, hasRunEventSink } from './run-events.js';
import { messageStreamer } from './llm/json-stream.js';
import type { LlmStreamHandlers } from './llm/types.js';

export const AGENT_CONTINUE_EVENT = 'agent.run.continue';

export interface DriveOutcome {
  runId: string;
  status: AgentRunRow['status'] | 'not_found';
  /** false when another invocation holds the lease (or the run is not drivable). */
  drove: boolean;
}

interface FinalizeInput {
  status?: 'completed' | 'partially_completed' | 'failed' | 'cancelled' | 'timed_out';
  message?: string;
  error?: { code: string; message: string };
}

const ResponseSchema = z.object({
  message: z.string().min(1).max(8000),
  claims: z.array(z.object({ stepId: z.string(), summary: z.string().max(300) })).default([]),
});

const TERMINAL_STEP = new Set<AgentStepRow['status']>([
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
]);
const REJECTED = 'REJECTED_BY_USER';
const NON_FAILURE_SKIPS = new Set([REJECTED]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface AgentRunnerDeps {
  db: Database;
  clock: Clock;
  logger: Logger;
  /** The LLM client for a user's runs (their own key, or the server's when optional). */
  llmFor: (userId: string) => Promise<LlmClient>;
  registry: ToolRegistry;
  settings: SettingsService;
  conversations: ConversationsService;
  outbox: OutboxService;
  toolServices: ToolServices;
  config: AgentConfig;
  connectedIntegrations: (userId: string) => Promise<ReadonlySet<IntegrationProvider>>;
  /** Long-term memories relevant to the request (optional). */
  memories?: (userId: string, query: string) => Promise<{ kind: string; content: string }[]>;
  /** Called after every drive (e.g. flush telemetry before a serverless invocation ends). */
  afterDrive?: () => Promise<void>;
}

/**
 * Drives one agent run: plan → validate → execute the step DAG (parallel where possible)
 * → observe → re-plan (bounded) → verify → respond. State is persisted after every
 * transition, so any invocation can pick up where the last one stopped.
 */
/** The LLM client of the run being driven (resolved once per drive from the run's owner). */
const runLlm = new AsyncLocalStorage<LlmClient>();

export class AgentRunner {
  constructor(private readonly d: AgentRunnerDeps) {}

  private get llm(): LlmClient {
    const client = runLlm.getStore();
    if (!client) throw new Error('LLM client used outside an agent run');
    return client;
  }

  private get repo() {
    return new AgentRepository(this.d.db);
  }

  private untrustedTools(): Set<string> {
    return new Set(
      this.d.registry
        .list()
        .filter((t) => t.ingestsUntrustedContent)
        .map((t) => t.name),
    );
  }

  continueEvent(runId: string, reason: string, availableAt?: Date): NewOutboxEvent {
    return {
      eventType: AGENT_CONTINUE_EVENT,
      payload: { runId },
      idempotencyKey: `agent-run:${runId}:${reason}`,
      aggregateType: 'agent_run',
      aggregateId: runId,
      availableAt,
    };
  }

  /** Runs the loop for up to `budgetMs`, then checkpoints and hands off via the outbox. */
  async drive(
    runId: string,
    budgetMs: number,
    opts: { includeAwaiting?: boolean } = {},
  ): Promise<DriveOutcome> {
    try {
      return await withObs({ runId }, () =>
        withSpan(
          'agent.drive',
          { 'jarvis.run_id': runId, 'agent.budget_ms': budgetMs },
          async (span) => {
            const outcome = await this.driveInner(runId, budgetMs, opts);
            span.setAttributes({ 'agent.status': outcome.status, 'agent.drove': outcome.drove });
            return outcome;
          },
        ),
      );
    } finally {
      await this.d.afterDrive?.().catch(() => undefined);
    }
  }

  private async driveInner(
    runId: string,
    budgetMs: number,
    opts: { includeAwaiting?: boolean },
  ): Promise<DriveOutcome> {
    const owner = `agent_${randomUUID()}`;
    const leased = await this.repo.acquireLease(
      runId,
      owner,
      this.d.clock.now(),
      this.d.config.leaseMs,
      opts.includeAwaiting,
    );
    if (!leased) {
      const run = await this.repo.findRunById(runId);
      return { runId, status: run?.status ?? 'not_found', drove: false };
    }
    const startedMs = Date.now();
    let run = leased;
    if (run.status === 'queued') {
      run = (await this.repo.updateLeased(run.id, owner, {
        status: 'planning',
        startedAt: run.startedAt ?? this.d.clock.now(),
        updatedAt: this.d.clock.now(),
      }))!;
    }
    let settings: UserSettings;
    try {
      settings = await this.d.settings.get(run.userId);
    } catch (err) {
      await this.finalize(run, owner, startedMs, null, {
        status: 'failed',
        error: { code: 'INTERNAL', message: (err as Error).message },
      });
      return { runId, status: 'failed', drove: true };
    }

    let llm: LlmClient;
    try {
      llm = await this.d.llmFor(run.userId);
    } catch (err) {
      const needsKey = err instanceof LlmKeyRequiredError;
      if (!needsKey) this.d.logger.error({ err, runId }, 'could not resolve the LLM client');
      await this.finalize(run, owner, startedMs, settings, {
        status: 'failed',
        error: {
          code: needsKey ? 'LLM_KEY_REQUIRED' : 'INTERNAL',
          message: (err as Error).message.slice(0, 500),
        },
        message: needsKey
          ? 'I need your own AI provider API key before I can help. Add one in Settings → AI provider (Anthropic, OpenAI or Google Gemini), then ask again.'
          : 'Sorry — something went wrong on my side while handling that.',
      });
      return { runId, status: 'failed', drove: true };
    }
    return runLlm.run(llm, () => this.driveWithLlm(run, owner, settings, startedMs, budgetMs));
  }

  private async driveWithLlm(
    run: AgentRunRow,
    owner: string,
    settings: UserSettings,
    startedMs: number,
    budgetMs: number,
  ): Promise<DriveOutcome> {
    const runId = run.id;
    try {
      const status = await this.loop(run.id, owner, settings, startedMs, budgetMs);
      return { runId, status, drove: true };
    } catch (err) {
      if (err instanceof LlmError)
        this.d.logger.warn({ err, runId }, 'agent run stopped: LLM unavailable');
      else this.d.logger.error({ err, runId }, 'agent run crashed');
      const fresh = (await this.repo.findRunById(runId))!;
      if (err instanceof PlanRejectedError) {
        await this.finalize(fresh, owner, startedMs, settings, {
          status: 'failed',
          error: { code: 'PLAN_INVALID', message: err.message.slice(0, 500) },
          message:
            "Sorry — I couldn't work out a valid way to do that. Could you rephrase or give a bit more detail?",
        });
        return { runId, status: 'failed', drove: true };
      }
      const llm = err instanceof LlmError;
      await this.finalize(fresh, owner, startedMs, settings, {
        status: 'failed',
        error: {
          code: llm ? 'LLM_ERROR' : 'INTERNAL',
          message: llm
            ? `Language model error (${err.kind})`
            : 'Unexpected error while running the request',
        },
        message: llm
          ? "Sorry — I couldn't reach the language model just now, so I didn't do anything further. Please try again in a moment."
          : 'Sorry — something went wrong on my side while handling that.',
      });
      return { runId, status: 'failed', drove: true };
    }
  }

  private async loop(
    runId: string,
    owner: string,
    settings: UserSettings,
    startedMs: number,
    budgetMs: number,
  ): Promise<AgentRunRow['status']> {
    const cfg = this.d.config;
    for (;;) {
      const run = (await this.repo.findRunById(runId))!;
      if (run.leaseOwner !== owner) return run.status; // lease lost; the new owner continues

      if (run.cancelRequestedAt) {
        return this.finalize(run, owner, startedMs, settings, { status: 'cancelled' });
      }
      const elapsed = Date.now() - startedMs;
      if (run.activeMs + elapsed > cfg.runDeadlineMs) {
        return this.finalize(run, owner, startedMs, settings, {
          status: 'timed_out',
          error: { code: 'RUN_DEADLINE', message: 'The run exceeded its time limit' },
        });
      }
      if (elapsed > budgetMs) return this.checkpoint(run, owner, startedMs);

      if (!run.currentPlan) {
        if (run.planIteration >= cfg.maxPlanIterations * run.attempt) {
          return this.finalize(run, owner, startedMs, settings, {
            error: {
              code: 'ITERATION_LIMIT',
              message: 'Reached the planning limit for one request',
            },
          });
        }
        const plan = await this.plan(run, owner, settings);
        if (plan.action !== 'execute') {
          const hadToolSteps = (await this.repo.stepsForRun(runId)).some(
            (st) => st.kind === 'tool',
          );
          // After tool work, the outcome of those steps decides the status; a pure answer is complete.
          return this.finalize((await this.repo.findRunById(runId))!, owner, startedMs, settings, {
            status: hadToolSteps ? undefined : 'completed',
            message: plan.message,
          });
        }
        continue;
      }

      const steps = await this.repo.stepsForRun(run.id);
      const current = steps.filter(
        (s) => s.kind === 'tool' && s.planIteration === run.planIteration,
      );
      const statusOf = new Map(current.map((s) => [s.stepKey, s.status]));

      // Dependents of failed/skipped steps can never run.
      const blocked = current.filter(
        (s) =>
          s.status === 'pending' &&
          s.dependsOn.some((d) =>
            ['failed', 'skipped', 'cancelled'].includes(statusOf.get(d) ?? ''),
          ),
      );
      if (blocked.length) {
        for (const s of blocked) {
          await this.repo.updateStep(s.id, {
            status: 'skipped',
            error: {
              code: 'DEPENDENCY_FAILED',
              message: 'Skipped because a step it depends on did not succeed',
            },
            completedAt: this.d.clock.now(),
          });
        }
        continue;
      }

      const ready = current.filter(
        (s) => s.status === 'pending' && s.dependsOn.every((d) => statusOf.get(d) === 'succeeded'),
      );
      if (ready.length) {
        if (run.status !== 'running')
          await this.repo.updateLeased(run.id, owner, {
            status: 'running',
            updatedAt: this.d.clock.now(),
          });
        await this.executeBatch(run, ready.slice(0, cfg.maxParallel), current, settings);
        continue;
      }

      if (current.some((s) => s.status === 'awaiting_approval')) {
        await this.repo.updateLeased(run.id, owner, {
          status: 'awaiting_approval',
          activeMs: run.activeMs + (Date.now() - startedMs),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: this.d.clock.now(),
        });
        return 'awaiting_approval';
      }

      // Every step of this plan is terminal.
      const failed = current.some((s) => s.status === 'failed');
      const canReplan = run.planIteration + 1 < cfg.maxPlanIterations * run.attempt;
      if ((run.currentPlan.replanAfter || failed) && canReplan) {
        await this.repo.updateLeased(run.id, owner, {
          currentPlan: null,
          planIteration: run.planIteration + 1,
          status: 'planning',
          updatedAt: this.d.clock.now(),
        });
        continue;
      }
      return this.finalize(run, owner, startedMs, settings, {});
    }
  }

  // ── planning ────────────────────────────────────────────────────
  private async plan(run: AgentRunRow, owner: string, settings: UserSettings): Promise<Plan> {
    const steps = await this.repo.stepsForRun(run.id);
    const history = await this.d.conversations.recentHistory(run.userId, run.conversationId, 30);
    const connected = await this.d.connectedIntegrations(run.userId);
    const memories = this.d.memories
      ? await this.d.memories(run.userId, run.input).catch((err: unknown) => {
          this.d.logger.warn(
            { err, runId: run.id },
            'memory lookup failed; planning without memories',
          );
          return [];
        })
      : [];
    const catalog = this.d.registry.catalog(
      (t) => !t.requiresIntegration || connected.has(t.requiresIntegration),
    );
    let usage: LlmUsageTotals = { ...run.llmUsage };
    let problems: string[] | undefined;
    const started = Date.now();
    // A direct answer (respond / clarify) is the final reply: stream it as it is written.
    // A plan that executes tools streams nothing (its message is not shown).
    const stream = this.replyStream(run.id, (fields) => {
      const action = fields.action;
      return !!action?.complete && (action.value === 'respond' || action.value === 'clarify');
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) stream?.onRestart();
      const result: LlmResult<Plan> = await this.llm.generateStructured(PlanSchema, {
        modelRole: 'planner',
        stream,
        temperature: 0.1,
        messages: buildPlanningMessages({
          settings,
          now: this.d.clock.now(),
          catalog,
          conversationSummary: null,
          history,
          observations: steps,
          untrustedTools: this.untrustedTools(),
          planIteration: run.planIteration,
          maxIterations: this.d.config.maxPlanIterations,
          historyBudgetTokens: this.d.config.historyBudgetTokens,
          planProblems: problems,
          memories,
        }),
      });
      usage = {
        inputTokens: usage.inputTokens + result.usage.inputTokens,
        outputTokens: usage.outputTokens + result.usage.outputTokens,
        calls: usage.calls + result.calls,
      };
      const plan = result.value;
      problems = validatePlan(plan, this.d.registry, { maxSteps: this.d.config.maxStepsPerPlan });
      const now = this.d.clock.now();
      const llmMeta = {
        model: result.model,
        usage: result.usage,
        calls: result.calls,
        latencyMs: Date.now() - started,
        repairs: attempt,
      };

      if (!problems.length) {
        const stored: StoredPlan = {
          intent: plan.intent,
          action: plan.action,
          message: plan.message,
          replanAfter: plan.replanAfter,
          steps: plan.steps.map((s) => ({
            id: s.id,
            tool: s.tool,
            purpose: s.purpose,
            args: s.args,
            dependsOn: s.dependsOn,
          })),
        };
        await this.d.db.transaction(async (tx) => {
          const repo = new AgentRepository(tx);
          await repo.upsertStep({
            runId: run.id,
            planIteration: run.planIteration,
            stepKey: 'plan',
            kind: 'plan',
            status: 'succeeded',
            output: stored,
            llmMeta,
            startedAt: now,
            completedAt: now,
          });
          if (plan.action === 'execute') {
            await repo.insertSteps(
              plan.steps.map((s) => ({
                runId: run.id,
                planIteration: run.planIteration,
                stepKey: s.id,
                kind: 'tool' as const,
                toolName: s.tool,
                purpose: s.purpose,
                dependsOn: s.dependsOn,
                args: s.args,
                createdAt: now,
              })),
            );
          }
          await repo.updateLeased(run.id, owner, {
            currentPlan: stored,
            status: plan.action === 'execute' ? 'running' : 'planning',
            llmUsage: usage,
            updatedAt: now,
          });
        });
        return plan;
      }
      await this.repo.upsertStep({
        runId: run.id,
        planIteration: run.planIteration,
        stepKey: 'plan',
        kind: 'plan',
        status: 'failed',
        output: plan,
        error: { code: 'PLAN_INVALID', message: problems.join('; ') },
        llmMeta,
        startedAt: now,
        completedAt: now,
      });
    }
    await this.repo.updateLeased(run.id, owner, { llmUsage: usage, updatedAt: this.d.clock.now() });
    throw new PlanRejectedError(problems ?? []);
  }

  // ── execution ───────────────────────────────────────────────────
  private async executeBatch(
    run: AgentRunRow,
    batch: AgentStepRow[],
    current: AgentStepRow[],
    settings: UserSettings,
  ) {
    const controller = new AbortController();
    // Cancellation reaches in-flight tools through their AbortSignal.
    const watcher = setInterval(() => {
      void this.repo.findRunById(run.id).then((r) => {
        if (r?.cancelRequestedAt) controller.abort(new Error('Run cancelled'));
      });
    }, 500);
    try {
      await Promise.all(
        batch.map((step) =>
          withSpan(
            `tool.${step.toolName}`,
            { 'tool.name': step.toolName ?? '', 'tool.step': step.stepKey },
            async () => {
              const info = { key: step.stepKey, tool: step.toolName, purpose: step.purpose };
              emitRunEvent(run.id, { type: 'step', ...info, status: 'running' });
              await this.executeStep(run, step, current, settings, controller.signal);
              if (hasRunEventSink(run.id)) {
                const after = await this.repo.findStep(step.id);
                emitRunEvent(run.id, { type: 'step', ...info, status: after?.status ?? 'unknown' });
              }
            },
          ),
        ),
      );
    } finally {
      clearInterval(watcher);
    }
  }

  private async failStep(
    step: AgentStepRow,
    error: StepError,
    status: 'failed' | 'cancelled' | 'skipped' = 'failed',
  ) {
    await this.repo.updateStep(step.id, { status, error, completedAt: this.d.clock.now() });
  }

  private async executeStep(
    run: AgentRunRow,
    step: AgentStepRow,
    current: AgentStepRow[],
    settings: UserSettings,
    cancelSignal: AbortSignal,
  ): Promise<void> {
    const tool = this.d.registry.get(step.toolName ?? '');
    if (!tool)
      return this.failStep(step, {
        code: 'UNKNOWN_TOOL',
        message: `Tool ${step.toolName} is not available`,
      });

    const outputs = new Map(
      current.filter((s) => s.status === 'succeeded').map((s) => [s.stepKey, s.output]),
    );
    let rawArgs: unknown;
    try {
      rawArgs = resolveRefs(step.args ?? {}, outputs);
    } catch (err) {
      if (err instanceof RefResolutionError)
        return this.failStep(step, { code: 'INVALID_REFERENCE', message: err.message });
      throw err;
    }
    const parsed = tool.input.safeParse(rawArgs);
    if (!parsed.success) {
      return this.failStep(step, {
        code: 'INVALID_ARGUMENTS',
        message: `Arguments do not match ${tool.name}'s input schema`,
        details: parsed.error.issues
          .slice(0, 10)
          .map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const args = parsed.data as Record<string, unknown>;
    const argsHash = hashArgs(args);
    const now = this.d.clock.now();

    const decision = evaluatePolicy({
      tool,
      args,
      settings,
      now,
      tainted: run.tainted,
      grantedPermissions: null,
      connectedIntegrations: await this.d.connectedIntegrations(run.userId),
    });
    if (decision.decision === 'deny') {
      return this.failStep(step, { code: decision.code, message: decision.reasons.join('; ') });
    }

    if (decision.decision !== 'allow') {
      const approval = step.approvalId
        ? await this.repo.findApprovalById(step.approvalId)
        : undefined;
      if (approval?.status === 'approved') {
        if (approval.argsHash !== argsHash) {
          return this.failStep(step, {
            code: 'ARGS_CHANGED_AFTER_APPROVAL',
            message: 'The action differs from what was approved, so it was not executed',
          });
        }
      } else {
        await this.requestApproval(
          run,
          step,
          tool,
          args,
          argsHash,
          decision.decision,
          decision.reasons,
          settings,
        );
        return;
      }
    }

    if (tool.maxCallsPerRun !== undefined) {
      const used = (await this.repo.toolCallsForRun(run.id)).filter(
        (c) => c.toolName === tool.name && c.status === 'succeeded',
      ).length;
      if (used >= tool.maxCallsPerRun) {
        return this.failStep(step, {
          code: 'TOOL_RUN_LIMIT',
          message: `${tool.name} can be used at most ${tool.maxCallsPerRun} times per request`,
        });
      }
    }
    if (!(await this.repo.reserveToolCall(run.id, this.d.config.maxToolCalls, now))) {
      return this.failStep(step, {
        code: 'TOOL_BUDGET_EXCEEDED',
        message: 'Too many tool calls in one request',
      });
    }
    await this.repo.updateStep(step.id, {
      status: 'running',
      resolvedArgs: args,
      policyDecision: decision.decision,
      attempt: step.attempt + 1,
      startedAt: now,
    });

    const idempotencyKey = toolIdempotencyKey(run.id, step.planIteration, step.stepKey);
    const previous = await this.repo.toolCallsForKey(idempotencyKey);
    const done = previous.find((c) => c.status === 'succeeded');
    if (done) {
      // Already executed (e.g. by an earlier attempt of this run) — never repeat a side effect.
      await this.repo.updateStep(step.id, {
        status: 'succeeded',
        output: done.output,
        completedAt: this.d.clock.now(),
      });
      return;
    }

    const maxAttempts = tool.maxAttempts ?? (tool.idempotent ? 3 : 1);
    let callNumber = previous.length;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      callNumber += 1;
      const started = Date.now();
      const call = await this.repo.insertToolCall({
        runId: run.id,
        stepId: step.id,
        userId: run.userId,
        toolName: tool.name,
        args,
        argsHash,
        idempotencyKey,
        attempt: callNumber,
        startedAt: this.d.clock.now(),
      });
      const timeoutMs = tool.timeoutMs ?? this.d.config.toolTimeoutMs;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([cancelSignal, timeout]);

      try {
        const raw = await Promise.race([
          tool.handler(args, this.toolContext(run, step, settings, signal, callNumber)),
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), {
              once: true,
            }),
          ),
        ]);
        const output = tool.output.safeParse(raw);
        if (!output.success) {
          const error = {
            code: 'INVALID_TOOL_OUTPUT',
            message: `${tool.name} returned an unexpected result`,
          };
          await this.repo.updateToolCall(call.id, {
            status: 'failed',
            error,
            latencyMs: Date.now() - started,
            completedAt: this.d.clock.now(),
          });
          return this.failStep(step, error);
        }
        await this.repo.updateToolCall(call.id, {
          status: 'succeeded',
          output: output.data,
          latencyMs: Date.now() - started,
          completedAt: this.d.clock.now(),
        });
        await this.repo.updateStep(step.id, {
          status: 'succeeded',
          output: output.data,
          error: null,
          completedAt: this.d.clock.now(),
        });
        if (tool.ingestsUntrustedContent && !run.tainted) {
          await this.repo.updateRun(run.id, { tainted: true });
          run.tainted = true;
        }
        return;
      } catch (err) {
        const cancelled = cancelSignal.aborted;
        const timedOut = !cancelled && timeout.aborted;
        let kind: 'retryable' | 'non_retryable' | 'unknown_outcome';
        let code: string;
        if (cancelled) [kind, code] = ['non_retryable', 'CANCELLED'];
        else if (err instanceof ToolError) [kind, code] = [err.kind, err.code];
        else if (err instanceof AppError) [kind, code] = ['non_retryable', err.code];
        else if (timedOut)
          [kind, code] = [tool.idempotent ? 'retryable' : 'unknown_outcome', 'TOOL_TIMEOUT'];
        else [kind, code] = ['non_retryable', 'TOOL_ERROR'];

        const details =
          err instanceof AppError && err.details?.length
            ? ` (${err.details.map((d) => d.message).join('; ')})`
            : '';
        const message = timedOut
          ? `${tool.name} did not finish within ${timeoutMs} ms`
          : `${(err as Error)?.message ?? String(err)}${details}`.slice(0, 500);
        const error: StepError = { code, message, retryable: kind === 'retryable' };
        await this.repo.updateToolCall(call.id, {
          status: kind === 'unknown_outcome' ? 'unknown_outcome' : 'failed',
          error,
          externalRef: err instanceof ToolError ? (err.externalRef ?? null) : null,
          latencyMs: Date.now() - started,
          completedAt: this.d.clock.now(),
        });
        if (cancelled) return this.failStep(step, error, 'cancelled');
        if (kind === 'retryable' && attempt < maxAttempts) {
          await sleep(Math.min(200 * 2 ** (attempt - 1), 2_000));
          continue;
        }
        return this.failStep(step, error);
      }
    }
  }

  private async requestApproval(
    run: AgentRunRow,
    step: AgentStepRow,
    tool: AnyTool,
    args: Record<string, unknown>,
    argsHash: string,
    decision: 'confirm' | 'approve',
    reasons: string[],
    settings: UserSettings,
  ) {
    const now = this.d.clock.now();
    let summary = `${tool.name} ${JSON.stringify(args)}`;
    if (tool.describeAction) {
      try {
        summary = await tool.describeAction(args as never, this.toolContext(run, step, settings));
      } catch (err) {
        this.d.logger.warn({ err, tool: tool.name }, 'describeAction failed; using raw arguments');
      }
    }
    const ttl =
      decision === 'approve' ? this.d.config.approvalTtlMs : this.d.config.confirmationTtlMs;
    await this.d.db.transaction(async (tx) => {
      const repo = new AgentRepository(tx);
      const approval = await repo.insertApproval({
        userId: run.userId,
        runId: run.id,
        stepId: step.id,
        toolName: tool.name,
        kind: decision === 'approve' ? 'approval' : 'confirmation',
        actionSummary: summary.slice(0, 2000),
        args,
        argsHash,
        riskLevel: tool.risk,
        tainted: run.tainted,
        expiresAt: new Date(now.getTime() + ttl),
        createdAt: now,
        updatedAt: now,
      });
      await repo.updateStep(step.id, {
        status: 'awaiting_approval',
        approvalId: approval.id,
        resolvedArgs: args,
        policyDecision: `${decision}: ${reasons.join('; ')}`,
      });
      await new AuditService(tx).record(
        {
          userId: run.userId,
          actorType: 'agent',
          actorId: run.id,
          action: 'approval.requested',
          resourceType: 'approval',
          resourceId: approval.id,
          runId: run.id,
          approvalId: approval.id,
          metadata: { tool: tool.name, kind: approval.kind, tainted: run.tainted },
        },
        SYSTEM_CONTEXT,
      );
    });
  }

  // ── checkpoint & finalize ──────────────────────────────────────
  private async checkpoint(
    run: AgentRunRow,
    owner: string,
    startedMs: number,
  ): Promise<AgentRunRow['status']> {
    const now = this.d.clock.now();
    const events = await this.d.db.transaction(async (tx) => {
      await new AgentRepository(tx).updateLeased(run.id, owner, {
        activeMs: run.activeMs + (Date.now() - startedMs),
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
      });
      return this.d.outbox.enqueue(tx, [this.continueEvent(run.id, `checkpoint:${randomUUID()}`)]);
    });
    await this.d.outbox.flush(events);
    return run.status;
  }

  private async finalize(
    run: AgentRunRow,
    owner: string,
    startedMs: number,
    settings: UserSettings | null,
    input: FinalizeInput,
  ): Promise<AgentRunRow['status']> {
    const now = this.d.clock.now();
    const steps = await this.repo.stepsForRun(run.id);
    const toolSteps = steps.filter((s) => s.kind === 'tool');
    const lastIteration = Math.max(-1, ...toolSteps.map((s) => s.planIteration));
    const latest = toolSteps.filter((s) => s.planIteration === lastIteration);

    // Verification of succeeded steps that support it.
    const verificationFailures: { step: string; message: string }[] = [];
    if (settings && !input.status) {
      for (const s of latest.filter((x) => x.status === 'succeeded')) {
        const tool = this.d.registry.get(s.toolName ?? '');
        if (!tool?.verify) continue;
        try {
          const v = await tool.verify(
            s.resolvedArgs as never,
            s.output as never,
            this.toolContext(run, s, settings),
          );
          if (!v.ok)
            verificationFailures.push({
              step: s.stepKey,
              message: v.message ?? 'verification failed',
            });
        } catch (err) {
          verificationFailures.push({ step: s.stepKey, message: (err as Error).message });
        }
      }
    }

    const realFailures = latest.filter(
      (s) =>
        s.status === 'failed' ||
        (s.status === 'skipped' && !NON_FAILURE_SKIPS.has(s.error?.code ?? '')),
    );
    const succeeded = latest.filter((s) => s.status === 'succeeded');
    let status = input.status;
    if (!status) {
      if (input.error && !succeeded.length) status = 'failed';
      else if (realFailures.length || verificationFailures.length || input.error)
        status = succeeded.length ? 'partially_completed' : 'failed';
      else status = 'completed';
    }

    let message = input.message;
    let usage = run.llmUsage;
    if (!message) {
      const composed =
        settings && status !== 'cancelled' && status !== 'timed_out' && toolSteps.length
          ? await this.composeResponse(run, toolSteps, settings).catch((err: unknown) => {
              this.d.logger.warn(
                { err, runId: run.id },
                'response composition failed; using template',
              );
              return null;
            })
          : null;
      if (composed) {
        message = composed.message;
        usage = {
          inputTokens: usage.inputTokens + composed.usage.inputTokens,
          outputTokens: usage.outputTokens + composed.usage.outputTokens,
          calls: usage.calls + composed.calls,
        };
      } else {
        message = templateSummary(status, toolSteps, input.error);
      }
    }

    const result = {
      message,
      steps: {
        succeeded: succeeded.length,
        failed: realFailures.length,
        rejected: latest.filter((s) => s.error?.code === REJECTED).length,
      },
      ...(verificationFailures.length ? { verificationFailures } : {}),
    };

    await this.d.db.transaction(async (tx) => {
      const repo = new AgentRepository(tx);
      const finalMessage = await this.d.conversations.appendMessage(
        run.userId,
        run.conversationId,
        {
          role: 'assistant',
          content: message!,
          contentJson: { runId: run.id, status },
          agentRunId: run.id,
        },
        tx,
      );
      await repo.upsertStep({
        runId: run.id,
        planIteration: run.planIteration,
        stepKey: `respond:${run.attempt}`,
        kind: 'respond',
        status: 'succeeded',
        output: { message, status },
        startedAt: now,
        completedAt: now,
      });
      if (status === 'cancelled' || status === 'failed' || status === 'timed_out') {
        await repo.cancelPendingApprovals(run.id, now);
        for (const s of steps.filter((x) => x.kind === 'tool' && !TERMINAL_STEP.has(x.status))) {
          await repo.updateStep(s.id, {
            status: 'cancelled',
            error: { code: 'RUN_ENDED', message: `Run ${status}` },
            completedAt: now,
          });
        }
      }
      await repo.updateLeased(run.id, owner, {
        status,
        result,
        error:
          input.error ??
          (status === 'failed' && realFailures[0]?.error
            ? { code: realFailures[0].error.code, message: realFailures[0].error.message }
            : null),
        finalMessageId: finalMessage.id,
        llmUsage: usage,
        activeMs: run.activeMs + (Date.now() - startedMs),
        leaseOwner: null,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      });
    });
    return status;
  }

  private toolContext(
    run: AgentRunRow,
    step: AgentStepRow,
    settings: UserSettings,
    signal?: AbortSignal,
    attempt = 1,
  ): ToolContext {
    return {
      userId: run.userId,
      runId: run.id,
      stepId: step.id,
      idempotencyKey: toolIdempotencyKey(run.id, step.planIteration, step.stepKey),
      attempt,
      signal: signal ?? AbortSignal.timeout(this.d.config.toolTimeoutMs),
      clock: this.d.clock,
      logger: this.d.logger.child({ runId: run.id, tool: step.toolName }),
      settings,
      services: this.d.toolServices,
      requestContext: { requestId: `run:${run.id}`, ip: null, userAgent: null },
      llm: this.llm,
    };
  }

  /**
   * Stream handlers that forward a structured reply's `message` field to this run's
   * streaming client, or undefined when nobody is listening (no streaming request).
   */
  private replyStream(
    runId: string,
    gate?: Parameters<typeof messageStreamer>[1],
  ): LlmStreamHandlers | undefined {
    if (!hasRunEventSink(runId)) return undefined;
    const streamer = messageStreamer((text) => emitRunEvent(runId, { type: 'delta', text }), gate);
    return {
      onText: (delta) => streamer.push(delta),
      onRestart: () => {
        if (streamer.emitted) emitRunEvent(runId, { type: 'reset' });
        streamer.reset();
      },
    };
  }

  /**
   * Final answer grounded in step outcomes. Every action the message claims must map to a
   * succeeded step; otherwise it is regenerated once, then replaced by a template.
   */
  private async composeResponse(run: AgentRunRow, steps: AgentStepRow[], settings: UserSettings) {
    const valid = new Set(
      steps
        .filter((s) => s.status === 'succeeded')
        .map((s) => `${s.stepKey}@${s.planIteration + 1}`),
    );
    let feedback: string | undefined;
    let usage = { inputTokens: 0, outputTokens: 0 };
    let calls = 0;
    // Streamed as written; if the claims check rejects it, the client is told to discard it
    // (regenerated text, or the template fallback, arrives with the final run).
    const stream = this.replyStream(run.id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) stream?.onRestart();
      const res = await this.llm.generateStructured(ResponseSchema, {
        modelRole: 'fast',
        stream,
        temperature: 0.3,
        messages: buildResponseMessages({
          request: run.input,
          settings,
          now: this.d.clock.now(),
          steps,
          untrustedTools: this.untrustedTools(),
          feedback,
        }),
      });
      usage = {
        inputTokens: usage.inputTokens + res.usage.inputTokens,
        outputTokens: usage.outputTokens + res.usage.outputTokens,
      };
      calls += res.calls;
      const bad = res.value.claims.filter((c) => !valid.has(c.stepId));
      if (!bad.length) return { message: res.value.message, usage, calls };
      feedback = `These claims refer to steps that did not succeed: ${bad.map((b) => b.stepId).join(', ')}. Only describe succeeded steps as done.`;
    }
    return null;
  }
}

export class PlanRejectedError extends Error {
  constructor(readonly problems: string[]) {
    super(`Plan rejected: ${problems.join('; ')}`);
  }
}

function templateSummary(
  status: string,
  steps: AgentStepRow[],
  error?: { code: string; message: string },
): string {
  const lines: string[] = [];
  if (status === 'cancelled') lines.push('Okay — I stopped working on that.');
  else if (status === 'timed_out') lines.push('That took longer than allowed, so I stopped.');
  else if (error) lines.push(`I couldn't finish that: ${error.message}.`);
  for (const s of steps) {
    const label = s.purpose ?? s.toolName ?? s.stepKey;
    if (s.status === 'succeeded') lines.push(`✓ ${label}`);
    else if (s.error?.code === REJECTED) lines.push(`– ${label} (you declined)`);
    else if (s.status === 'failed') lines.push(`✗ ${label} — ${s.error?.message ?? 'failed'}`);
    else if (s.status === 'skipped' || s.status === 'cancelled')
      lines.push(`– ${label} (not done)`);
  }
  if (lines.length === 0) lines.push(status === 'completed' ? 'Done.' : 'Nothing was done.');
  return lines.join('\n');
}
