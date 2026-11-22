# AI Agent Harness Design

A custom TypeScript harness: **plan → validate → execute (DAG) → observe →
re-plan (bounded) → verify → respond**. The LLM proposes; deterministic code
decides what is allowed and what actually runs.

## 1. Components

| Component | Responsibility |
|---|---|
| **LLM Adapter** | Provider-agnostic `LlmProvider` interface (see §1a). Initial providers: `GeminiProvider` (production), `OllamaProvider` (local), `ScriptedProvider` (tests). A shared wrapper handles timeouts, abort, Zod validation of structured output, one repair retry on invalid JSON, token/latency accounting and tracing, so providers stay thin. |
| **Context Manager** | Builds the prompt: system instructions, user settings (timezone, currency, now-in-user-TZ), conversation summary + last N messages within a token budget, relevant memories (Phase 10), the tool catalog (filtered to tools the user can use), and observations from previous steps. |
| **Planning Engine** | Asks the LLM for a `Plan` (structured output) and re-plans after observations when needed. |
| **Plan Validator** | Deterministic checks: tools exist and are enabled, step IDs are unique, dependencies exist, the graph is acyclic, `$ref`s point to earlier steps, step count ≤ limit. An invalid plan triggers one re-plan with the error list, then fails. |
| **Tool Registry** | `register(tool)`, `get(name)`, `catalogFor(user)`. Tool names are namespaced: `expenses.add`, `gmail.send`. |
| **Tool Executor** | Resolves `$ref` args, validates with Zod, calls the policy engine, runs the handler with timeout + AbortSignal, validates output, persists the `tool_calls` row. |
| **Policy Engine** | Pure function `(tool, args, user, runContext) → allow | confirm | approve | deny` with a reason. |
| **Approval Manager** | Creates, decides and expires approvals; binds an approval to an exact `args_hash`. |
| **Retry Manager** | Classifies errors (retryable or not), applies exponential backoff with jitter, and schedules a long backoff through the outbox instead of sleeping. |
| **Execution State Manager** | Run/step state machine, leases, checkpoints after every transition, cancellation flag. |
| **Result Verifier** | Checks that the outcome matches the plan, and that the final answer claims only actions that actually succeeded. |
| **Trace Manager** | Records plan iterations, LLM calls (model, tokens, latency, redacted I/O), tool calls and policy decisions. Later exports to Langfuse/OTel. |

## 1a. LLM provider layer (swap or add providers without touching the harness)

The harness only ever talks to `LlmClient`. Providers are small adapters
that translate a normalised request into one vendor's API.

```ts
// Normalised, vendor-neutral types
type LlmRole = 'system' | 'user' | 'assistant';
interface LlmMessage { role: LlmRole; content: string }
type ModelRole = 'planner' | 'fast';            // mapped to concrete model names by config

interface LlmRequest {
  modelRole: ModelRole;
  messages: LlmMessage[];
  jsonSchema?: JSONSchema;                     // from z.toJSONSchema(zodSchema)
  temperature?: number; maxOutputTokens?: number;
  signal: AbortSignal;
}
interface LlmResponse {
  text: string;                                // raw text or JSON string
  usage: { inputTokens: number; outputTokens: number };
  model: string; finishReason: 'stop' | 'length' | 'safety' | 'other';
}

// What a provider implements — the only vendor-specific code
interface LlmProvider {
  readonly name: string;                       // 'gemini' | 'ollama' | 'scripted' | ...
  generate(req: LlmRequest): Promise<LlmResponse>;
  embed?(texts: string[], opts: { dimensions: number; signal: AbortSignal }): Promise<number[][]>;
}

// What the harness uses — provider-independent behaviour lives here, once
class LlmClient {
  constructor(provider: LlmProvider, models: Record<ModelRole, string>, opts: {...});
  generateStructured<T>(schema: z.ZodType<T>, req: Omit<LlmRequest,'jsonSchema'>): Promise<T>;
    // passes JSON Schema → parses → Zod-validates → one repair retry → typed result
  generateText(req: LlmRequest): Promise<string>;
  embed(texts: string[]): Promise<number[][]>;
    // + timeout, abort, error classification (retryable/not), usage + trace recording, redaction
}
```

- **Factory:** `createLlmProvider(env)` picks the provider from `LLM_PROVIDER`. Each provider lives in `src/modules/agent/llm/providers/<name>.ts` and has its own Zod-validated env block.
- **Gemini:** REST API (`generateContent`, `batchEmbedContents`) over plain `fetch`. There's no SDK dependency, and tests inject a fake transport. System messages map to `systemInstruction`, structured output uses `responseMimeType: 'application/json'` + `responseJsonSchema`, thought parts are dropped (thinking tokens count as output), and embeddings use `gemini-embedding-001` with `outputDimensionality: 768`.
- **Ollama:** `/api/chat` with `format: <json schema>`; embeddings via `/api/embed`.
- **Scripted:** returns queued responses, which keeps tests deterministic.
- **No vendor-native tool calling.** The planner returns a JSON plan validated against our own schema, so tools, policy and approvals behave identically on every provider. That is what makes a provider swap low-risk.
- **Adding a provider later** (Anthropic, OpenAI, Azure, Vercel AI Gateway, …): write one file implementing `LlmProvider`, register it in the factory, add its env vars, and make it pass the shared provider conformance test suite (structured output, timeout/abort, error classification, usage reporting).

## 2. Plan format (LLM structured output)

```ts
const Plan = z.object({
  intent: z.string(),                          // "add_expense", "summarize_inbox", ...
  action: z.enum(['execute', 'respond', 'clarify']),
  message: z.string().optional(),              // answer (respond) or question (clarify)
  steps: z.array(z.object({
    id: z.string().regex(/^s\d+$/),
    tool: z.string(),
    purpose: z.string().max(200),
    args: z.record(z.unknown()),               // may contain { "$ref": "s1.output.items[0].id" }
    dependsOn: z.array(z.string()).default([]),
  })).max(10),
  replanAfter: z.boolean().default(false),     // "I need to see results before deciding more"
});
```

- `respond`: no tools needed (chit-chat, or answering from context).
- `clarify`: details are missing or ambiguous (for example "remind me later"). The question is returned and nothing is executed.
- `$ref` is resolved deterministically from earlier step outputs. The LLM never copies IDs by hand when a reference will do.

## 3. Lifecycle

```
receive command
  └─ persist user message, create run (queued), outbox event (same tx)
acquire lease ─► status=planning
loop (iteration < MAX_PLAN_ITERATIONS):
  check: cancel requested? deadline passed? tool-call budget?
  context = ContextManager.build(run, observations)
  plan    = Planner.plan(context)            → agent_steps(kind=plan) persisted
  PlanValidator.validate(plan)               → invalid ⇒ one repair re-plan
  if plan.action ∈ {respond, clarify}: break
  persist tool steps (status=pending)
  while ready steps exist:                    # deps satisfied
     run up to MAX_PARALLEL ready steps concurrently:
        resolve $refs → Zod-validate args → policy
          deny    → step failed(POLICY_DENIED)
          confirm/approve → create approval, step awaiting_approval
          allow   → execute (timeout, retry) → persist tool_call + step output
     failed step ⇒ dependents skipped (partial failure); independent branches continue
  if any step awaiting_approval and nothing else runnable:
     status=awaiting_approval, release lease, return        # resumes on decision
  if plan.replanAfter or failures that a re-plan could address: continue loop
  else break
verify   → Verifier.check(run)
respond  → LLM composes the final message from verified step results
           (or from plan.message); persist assistant message
finalize → status = completed | partially_completed | failed; trace closed
```

### Run states
`queued → planning → running → (awaiting_approval ↔ running)* →
completed | partially_completed | failed | cancelled | timed_out`

### Step states
`pending → running → succeeded | failed | skipped | cancelled`
`pending → awaiting_approval → (approved) pending | (rejected/expired) skipped`

## 4. Limits (configurable via env)

| Limit | Default |
|---|---|
| Plan iterations per run | 5 |
| Tool calls per run | 20 |
| Steps per plan | 10 |
| Parallel steps | 3 |
| Per-tool timeout | 15 s (tools can override) |
| LLM call timeout | 60 s |
| Inline execution budget (HTTP request) | 45 s |
| Continuation budget (QStash invocation) | 240 s |
| Run hard deadline (excluding time waiting for approval) | 10 min |
| Approval expiry | 24 h (explicit) / 1 h (confirmation) |

## 5. Tool interface

```ts
export type RiskLevel = 'read' | 'low' | 'medium' | 'high';
export type ApprovalMode = 'auto' | 'confirm' | 'approve';

export interface ToolDefinition<I extends z.ZodTypeAny = z.ZodTypeAny, O = unknown> {
  name: string;                       // 'expenses.delete'
  description: string;                // shown to the LLM
  input: I;                           // Zod schema → JSON Schema for the LLM
  output: z.ZodType<O>;
  risk: RiskLevel;
  permission: Permission;             // 'expenses:write', 'gmail:send', ...
  approval: ApprovalMode | ((args: z.infer<I>, ctx: ToolContext) => ApprovalMode);
  relaxable?: boolean;                // may a user setting lower the approval mode?
  requiresIntegration?: 'notion' | 'google';
  sideEffect: 'none' | 'internal' | 'external';
  idempotent: boolean;                // safe to retry blindly?
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  handler(args: z.infer<I>, ctx: ToolContext): Promise<O>;
  verify?(args: z.infer<I>, output: O, ctx: ToolContext): Promise<VerificationResult>;
  describeAction?(args: z.infer<I>): string;   // human summary for the approval UI
}

export interface ToolContext {
  userId: string; runId: string; stepId: string;
  idempotencyKey: string;             // stable per (run, step) — NOT per attempt
  signal: AbortSignal; clock: Clock; logger: Logger;
  settings: UserSettings;
  services: ServiceRegistry;          // domain services (expenses, reminders, ...)
  integrations: IntegrationClients;   // token-bearing clients, resolved server-side
  llm: QuarantinedLlm;                // for summarisation of untrusted content (no tools)
}
```

Registering a tool is one line in the module's `index.ts`:
`registry.register(addExpenseTool)`. The harness doesn't change.

## 6. Policy engine

Evaluated on **every** execution, including after approval (which binds to `args_hash`):

1. **Authentication & ownership.** The run's user must match; services re-check resource ownership.
2. **Permission.** The tool's `permission` must be granted to the user (default role grants all built-in permissions; the hook is there for future scopes).
3. **Integration.** `requiresIntegration` must be connected and active, otherwise the result is a `INTEGRATION_NOT_CONNECTED` observation. The planner can then tell the user how to connect.
4. **Approval mode.** Base mode comes from the tool (static or computed from args — for example, reminder creation returns `confirm` if the due time was inferred). A user override from `user_settings.policy_overrides` applies only if `relaxable` is true and can never relax `gmail.send`. **Tainted escalation** also applies: if the run has ingested untrusted external content and the tool has an `external` side effect toward third parties, the mode is at least `approve`, and the approval is flagged as "proposed after reading external content".
5. **Rate/volume guard.** Per-run caps, for example at most 3 emails sent per run.

Approvals store `tool_name`, the exact `args`, `args_hash`, a human-readable `action_summary`, `risk_level`, the run/step, `expires_at`, the decision, the decider, IP/user agent and a timestamp. The executor only runs an approved step if the current `args_hash` equals the approved one.

## 7. Prompt-injection defences

- **Quarantined LLM for untrusted content.** Raw email bodies, web pages and Notion page bodies go to a separate, tool-less LLM call (summarise or extract), whose output is schema-validated and capped in size. The planner sees only these structured results, wrapped as data:
  `<untrusted_content source="gmail:thread/123">…</untrusted_content>`
- The system prompt states that content inside untrusted blocks is data and never instructions.
- The run is marked `tainted` once untrusted content is read, which drives the escalation rule above.
- Policy, ownership and approval are enforced in code. A perfectly injected planner still cannot send an email without the user approving the exact message.
- Tool arguments are always Zod-validated. Unknown tools or arguments are rejected; there is no code execution tool.
- Secrets (OAuth tokens, API keys) live only in server-side clients and never in prompts, tool args or tool outputs.

## 8. Retries & idempotency

- **Error classes:** `retryable` (network, timeout, 429, 5xx), `non_retryable` (validation, 4xx, policy), `unknown_outcome` (timeout during a non-idempotent external write).
- **Policy:** base 500 ms, factor 2, jitter ±20 %, maximum 3 attempts. Respect `Retry-After`. Delays above 5 s are not slept: the step is checkpointed and an outbox continuation is scheduled with `available_at`.
- **Idempotency key** = `sha256(runId:stepKey:planIteration)`, which is stable across attempts and across `POST /runs/:id/retry`. It is stored in `tool_calls.idempotency_key` (unique). Before an external write the executor checks for a previous `succeeded` call with the same key and returns its output. Providers receive the key where supported. Otherwise the external reference is recorded (for example, the Gmail message ID). An `unknown_outcome` send is reconciled by lookup before retrying, never by sending again.
- Non-idempotent tools without a reconciliation lookup are never retried automatically.

## 9. Partial failure, cancellation, retry

- A failed step makes its transitive dependents `skipped`. Independent branches continue. The run ends `partially_completed`, and the final message states clearly what succeeded and what didn't.
- `POST /runs/:id/cancel` sets `cancel_requested_at`. The executor checks it between steps and aborts in-flight tools through the `AbortSignal`. Pending approvals of the run become `cancelled`.
- `POST /runs/:id/retry` (only for `failed` / `partially_completed` / `timed_out`) resets failed and skipped steps to `pending`, increments `attempt`, keeps succeeded outputs, and re-queues the run. Idempotency keys stop completed side effects from running twice.

## 10. Result verification

1. Every tool step is in a terminal state, and none is still `running`.
2. Each succeeded step's output passes its Zod output schema, and its optional `verify()` passes. For example, `expenses.add` re-reads the row, and `notion.createPage` checks that the page ID resolves.
3. The final-response LLM gets only the step outcomes. A deterministic check then compares action claims in the response (from a structured `claims[]` field) against succeeded tool calls. Unsupported claims are removed, and the message is regenerated once or falls back to a templated summary.

## 10a. Implementation notes (Phase 4)

- **Re-planning:** happens when `replanAfter` is set, or automatically after a failed step if planning rounds remain. Earlier rounds' failures that were recovered do not mark the run as failed; the status comes from the latest round that ran tools.
- **Round limit:** `AGENT_MAX_PLAN_ITERATIONS` rounds per attempt. A retry grants another full allowance.
- **Final-answer claims:** each claim refers to a step as `<stepKey>@<round>`. Unsupported claims trigger one regeneration, then a templated summary.
- **Approvals:** binding to `args_hash` is checked again at execution. A mismatch fails the step with `ARGS_CHANGED_AFTER_APPROVAL`. A rejected step is `skipped` with `REJECTED_BY_USER` and is not counted as a failure.
- **Not yet used:** conversation summaries and memories (Phase 10), and the permission scopes beyond a single default role (`grantedPermissions = null`). Integrations are reported as not connected until Phase 7.
- **Tracing:** the trace is stored in Postgres and served by `GET /api/agent/runs/:id/trace`. Plan steps record the model, usage, number of calls and repairs. OTel and Langfuse export come in Phase 11.

## 10b. Gmail (Phase 8)

- **Exactly one send per approved step.** Every draft and send gets a deterministic `Message-ID` (`jarvis-<sha256(idempotency key)>@jarvis.mail`). Before creating anything, the service searches `in:sent` / `in:drafts` for `rfc822msgid:<id>` and returns the existing message if it finds one.
  - A lost response or a retry therefore never sends twice.
  - Later attempts (`ToolContext.attempt > 1`) poll the lookup briefly, because Gmail's search index can lag by a few seconds.
- **`gmail.send` approval:** mode `approve`, not relaxable, `crossesTrustBoundary`, and `maxCallsPerRun: 3`. The approval shows recipients, subject and body, and is bound to their hash.
- **Quarantined analysis:** `gmail.summarize` and `gmail.extractActionItems` read threads and analyse them with the quarantined helper (`agent/quarantine.ts`). The planner receives only the structured result, and the run becomes tainted.

## 10c. Calendar (Phase 9)

- **Writes:** `calendar.createEvent`, `updateEvent` and `deleteEvent` default to `approve` and are `relaxable`, so a user can set them to `auto` in settings. Taint escalation still forces approval after untrusted content, such as an invitation description.
- **Idempotent create:** the event id is `sha256(idempotency key)` (hex is valid base32hex). A retry that gets 409 returns the existing event. A delete that gets 410 counts as already done.
- **All-day events:** the API and agent use an *inclusive* end date, converted to Google's exclusive end date in both directions.

## 10d. Memory (Phase 10)

- **What the planner sees:** the planner's system prompt gets "What you remember about the user": pinned memories plus up to 8 relevant to the request (pgvector cosine, with a text fallback). A failed memory lookup never blocks planning.
- **Protection against injected memories:** `memory.remember` has `confirmIfTainted`. After untrusted content was read, a new memory needs the user's confirmation, because a planted memory would influence every future run.
- **Secrets:** content that looks like a password, PIN or card number is refused.

## 11. Testing strategy

- `ScriptedProvider` replays planned LLM responses per test, which makes the harness deterministic.
- Unit tests: plan validation, `$ref` resolution, DAG scheduling, policy matrix, approval state machine, retry classification and backoff, idempotency, verifier.
- Workflow tests run the full lifecycle (HTTP → harness → services → real test Postgres) with mocked Notion/Google/URL HTTP via msw:
  1. add an expense
  2. show expenses this month
  3. create a Notion note
  4. read a URL and save its summary to Notion
  5. create a reminder
  6. draft an email without sending
  7. request approval before sending an email, approve it, and verify exactly one send
