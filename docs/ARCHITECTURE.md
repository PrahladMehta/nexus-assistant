# Architecture

## 1. Overview

```
            ┌──────────── Client (web / mobile / CLI) ─────────────┐
            │      cookie or Bearer session  ·  polls run status   │
            └───────────────────────────┬──────────────────────────┘
                                        │ HTTPS
┌───────────────────────────────────────▼────────────────────────────────────────┐
│ Express 5 app (Vercel Function, Fluid Compute)                                 │
│                                                                                │
│  middleware: requestId → logger → security headers → CORS → rate limit         │
│              → body parser (raw for /webhooks) → auth → routes → error handler │
│                                                                                │
│  routes (thin) ──► application services ──► repositories ──► Drizzle ──► pg    │
│                          │                                                     │
│                          ▼                                                     │
│                 ┌─────────────────── Agent Harness ───────────────────┐        │
│                 │ Context Mgr · Planner · Plan Validator · Executor    │        │
│                 │ Tool Registry · Policy Engine · Approval Mgr         │        │
│                 │ Retry Mgr · State Mgr · Verifier · Trace Mgr         │        │
│                 └───────┬───────────────────────────┬─────────────────┘        │
│                         │ LLM Adapter               │ Tools (per module)       │
│                         ▼                           ▼                          │
│             Ollama / Gemini            Expenses · Reminders · Notion · Gmail   │
│                                        Calendar · Memory · Digest              │
│                                                                                │
│  Jobs: outbox writer (same tx) → dispatcher → QStash publish                   │
│        /api/webhooks/qstash (signature verified) → job handlers                │
└───────────────┬──────────────────────────────────────┬─────────────────────────┘
                │                                      │
        ┌───────▼────────┐                    ┌────────▼────────┐
        │ Neon Postgres  │                    │  Upstash QStash  │
        │ source of truth│                    │ delivery/delays  │
        │ + pgvector     │                    │ + cron schedules │
        └────────────────┘                    └─────────────────┘
```

Postgres is the **source of truth** for every state: runs, steps, approvals,
reminders, jobs and outbox events. QStash only *delivers* "please process X"
HTTP calls, either now, at a future time, or on a cron. Every handler reloads
state from Postgres and is idempotent, so a duplicate, late or stale QStash
message is harmless.

## 2. Layering rules

| Layer | Responsibility | May depend on |
|---|---|---|
| `routes` | Parse/validate request (Zod), call one service method, send envelope | services, core/http |
| `service` | Business rules, transactions, authorization checks, audit, outbox events | repositories, other services (via interfaces), core |
| `repository` | SQL via Drizzle; always filters by `userId`; no business rules | db |
| `schema` | Drizzle table definitions | — |
| `validation` | Zod request/response schemas | — |
| `types` | Domain types | — |
| `tools` | Agent tool definitions that call the module's **service** (never the repository) | service, tools/types |

Tools call the same services the REST API uses, so the agent and the API
share one set of business rules and authorization checks.

## 3. Directory layout

```
src/
  index.ts                 # builds app; default export for Vercel; listens locally
  app.ts                   # createApp(deps) – composition root, testable
  config/env.ts            # Zod-validated environment (fails fast)
  db/
    client.ts              # pg Pool + drizzle instance
    tx.ts                  # withTransaction(fn)
    schema/index.ts        # re-exports every module's tables
    migrations/            # drizzle-kit SQL (committed)
  core/
    http/                  # envelope, errors→HTTP mapping, validate(), pagination, asyncHandler
    errors/                # AppError, NotFound, Forbidden, Validation, Conflict, ...
    auth/                  # requireAuth middleware, session cookie helpers
    security/              # crypto (AES-GCM), ssrf-safe fetch, redaction, rate limiter
    time/                  # timezone helpers (Luxon), clock abstraction (testable)
    logging/               # pino logger
    idempotency/
  modules/
    auth/  users/  settings/  conversations/  audit/
    agent/
      llm/                 # LlmProvider interface, provider factory,
                           # providers/{gemini,ollama,scripted}.ts
      context/  planning/  executor/  policy/  approvals/
      retry/  state/  verifier/  trace/
      agent.service.ts  agent.routes.ts
    tools/                 # ToolDefinition types, registry, executor glue
    integrations/          # OAuth framework, token vault, provider configs
    notion/  expenses/  reminders/  gmail/  calendar/  memory/  digest/
    jobs/                  # outbox repo, dispatcher, qstash client/receiver,
                           # scheduled_jobs, handler registry, reconciliation
  routes.ts                # mounts all module routers under /api
tests/
  unit/  integration/  workflows/  helpers/ (factories, test db, scripted LLM, msw handlers)
```

Each domain module follows the same layout:

```
modules/expenses/
  expenses.routes.ts  expenses.service.ts  expenses.repository.ts
  expenses.schema.ts  expenses.validation.ts  expenses.types.ts
  expenses.tools.ts   index.ts
```

## 4. Request/response conventions

Success:
```json
{ "data": { ... }, "meta": { "requestId": "req_...", "pagination": { "nextCursor": "…", "limit": 20 } } }
```
Error:
```json
{ "error": { "code": "VALIDATION_ERROR", "message": "Human readable", "details": [ ... ] },
  "meta": { "requestId": "req_..." } }
```
- Error codes: `VALIDATION_ERROR` 400, `UNAUTHENTICATED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409, `RATE_LIMITED` 429, `INTEGRATION_NOT_CONNECTED` 409, `APPROVAL_EXPIRED` 410, `INTERNAL` 500.
- Pagination: cursor-based (`?limit=&cursor=`). The cursor is an opaque base64 of `(sort_key, id)`.
- Unknown errors are logged with the request ID and returned as `INTERNAL` with no stack trace or internals.
- Mutating endpoints accept an `Idempotency-Key` header where duplicates matter (expenses, reminders, agent run).

## 5. Dependency injection

`createApp(deps)` receives a `Deps` object (db, clock, llm, dispatcher, http
clients for Notion and Google, crypto, logger). Production builds it from
env. Tests substitute a scripted LLM, a fake clock, an in-process dispatcher
and msw-mocked HTTP. Nothing reads `process.env` outside `config/env.ts`.

## 6. Agent execution on serverless

Agent runs must survive the function timeout and pause for approvals.

1. `POST /api/agent/run` stores the user message and creates an `agent_runs` row (`queued`). It also writes an outbox event `agent.run.continue` in the **same transaction**.
2. The request then tries to **execute inline** within a budget (default 45 s). It first acquires a lease (`lease_owner`, `lease_expires_at`) with a conditional UPDATE so only one invocation ever drives a run.
3. If the run finishes, the response contains the final result (HTTP 200). Otherwise it returns 202 with the run ID, and the client polls `GET /api/agent/runs/:id`.
4. Unfinished work is continued by the outbox event → QStash → `/api/webhooks/qstash`, which acquires the lease and continues from the last persisted step.
5. When a step needs approval, the run moves to `awaiting_approval` and the lease is released. `POST /api/approvals/:id/approve` writes an outbox event `agent.run.continue`, then also tries an inline continuation.

Because state is persisted after every step, a crash at any point loses at
most the in-flight step. Retrying that step is safe thanks to idempotency
keys (see `AI_AGENT_DESIGN.md`).

## 7. Background processing

```
service tx ──► INSERT business rows + INSERT outbox_events  (atomic)
                   │
                   ▼ after commit (best-effort, immediate)
           dispatcher.flush(eventIds) ──► QStash publish (deduplicationId = event.id,
                   │                                       notBefore = available_at)
                   ▼
   QStash ──► POST /api/webhooks/qstash  (verify signature on RAW body)
                   │
                   ▼
   claim: UPDATE outbox_events SET status='processing', locked_until=now()+lease
          WHERE id IN (SELECT id … FOR UPDATE SKIP LOCKED) RETURNING *
                   │
                   ▼
   handler(event) — idempotent; re-reads current DB state (e.g. reminder cancelled? version changed?)
                   │
         ┌─────────┴──────────┐
     success                failure
     status=completed       attempts++, available_at = now()+backoff → re-dispatch
                            attempts ≥ max → status=dead (dead letter) + audit
```

- **Reconciliation cron** (QStash schedule, every 5 min, `jobs.reconcile`):
  - publishes `pending` events whose immediate dispatch failed;
  - resets `processing` events whose lease expired (stale recovery);
  - finds `scheduled_jobs` past `run_at` + grace that have not completed, and re-dispatches them (delivery verification);
  - expires stale approvals and stuck agent-run leases.
- **Local dev:** `InlineDispatcher` processes due events in-process right after commit. The dev server runs reconciliation every 30 s so delayed jobs fire. Config refuses the inline dispatcher in preview and production. Alternatively, run the QStash dev server (`npx @upstash/qstash-cli dev`) with `JOB_DISPATCHER=qstash`.
- **Tests:** `RecordingDispatcher` records deliveries, and the test drives `EventProcessor.process(id)` with a fake clock.
- **Replay:** a valid signature can be replayed for about 5 minutes. This is harmless because every handler is idempotent and re-reads state.
- **Scheduled work** (reminders, digests) lives in `scheduled_jobs`. Delivery uses an outbox event with `available_at = run_at`, published with QStash `notBefore`. Rescheduling bumps `scheduled_jobs.version`; a message carrying an old version is acknowledged and ignored.

## 8. Integrations

- A generic OAuth 2.0 framework (Authorization Code + PKCE) handles state stored hashed in `oauth_states` (one-time, 10 min TTL) and token exchange.
- Tokens are encrypted with AES-256-GCM (key versioning) before storage and refreshed transparently by a `TokenVault`.
- Provider clients (Notion, Gmail, Calendar) are thin typed wrappers. Tools get them from `ToolContext`; tokens never appear in tool arguments, LLM prompts or logs.
- URL reading goes through `safeFetch`, which provides SSRF protection, size and time limits and content-type allowlisting. Readable text is extracted with `@mozilla/readability` + `linkedom`.

## 9. Observability

- Every request has a `requestId`, which is propagated to logs, audit logs and agent traces.
- The agent trace (runs → steps → tool calls, plus LLM call metadata) lives in Postgres and is served by `GET /api/agent/runs/:id/trace`.
- Phase 11 adds OpenTelemetry spans (HTTP, DB, LLM, tools) and Langfuse export for LLM generations, with redaction applied before export.

## 10. Why these choices

- **Express on Vercel:** Express runs natively on Vercel Fluid Compute, which reuses instances and keeps cold starts low. The same code also runs on any Node host or container if you move off Vercel.
- **`pg` driver for Neon and local:** interactive transactions and `FOR UPDATE SKIP LOCKED` need a real connection. The Neon pooled endpoint plus `pg.Pool` with a small max works on Fluid Compute, and the same driver works against local Docker.
- **Outbox + QStash instead of a queue:** atomic with business writes, no extra infrastructure, and Postgres stays authoritative.
- **Polling first:** simple and robust on serverless. SSE can be added later without changing the harness.
