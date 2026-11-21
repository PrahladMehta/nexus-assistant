# Implementation Plan

Phases are built one at a time. Each phase leaves the app **runnable**, ships
its own migrations, tests and doc updates, and ends with a phase report:
files, features, DB changes, test results, known limitations, next phase.
A feature is not marked done if it only has placeholder or mocked production
logic. Mocks are for tests only.

## Changes from the original brief's phase order

| Change | Reason |
|---|---|
| Next.js → **Express 5** | User decision. Same Vercel/Neon/QStash deployment model. |
| **Background infra (outbox + QStash) moved to Phase 3**, before the agent | Agent continuation after approvals/timeouts, reminders and the digest all depend on it. Building it first avoids rewriting the harness later. |
| **Expenses (Phase 5) before Notion** | It has no external dependency, so it is the cleanest end-to-end proof of the harness with real tools. |
| **OAuth/integration framework lands with Notion (Phase 7)** | First provider that needs it; Gmail and Calendar reuse it. |
| Hardening split out as Phase 11 | The brief's Phase 9 already had a lot in it. |

## Phase overview

| # | Phase | Depends on | Outcome |
|---|---|---|---|
| 0 | Architecture & docs | — | This documentation set ✅ |
| 1 | Foundation & auth | 0 | Runnable Express API, DB, migrations, auth, errors, rate limiting, audit, test harness, smoke deploy |
| 2 | Conversations & LLM adapter | 1 | Conversations/messages API, LLM adapters with structured output |
| 3 | Background infrastructure | 1 | Outbox, dispatcher, QStash webhook, scheduled jobs, reconciliation, dead letter |
| 4 | Agent harness | 2, 3 | Plan/execute/verify loop, tool registry, policy, approvals, retries, traces, agent API |
| 5 | Expenses | 4 | Expense API + 6 agent tools, summaries, export |
| 6 | Reminders | 3, 4 | Reminder API + tools, scheduled delivery, cancellation safety |
| 7 | Integrations framework + Notion + URL reading | 4 | OAuth + token vault, 6 Notion tools, SSRF-safe URL summary |
| 8 | Gmail | 7 | 6 Gmail tools, approval-gated send, email reminder channel |
| 9 | Google Calendar | 7 | 5 Calendar tools, availability, approval-gated changes |
| 10 | Memory, digest, pgvector | 4–9 | Memories API + tools, daily digest, semantic search |
| 11 | Hardening, observability, deployment, E2E | all | OTel + Langfuse, security review, CI/CD, production deploy, E2E suite |

---

## Phase 1 — Foundation & auth
**Build**
- Project scaffold: TypeScript strict, ESM, tsx, ESLint + Prettier, Vitest, `docker-compose.yml` (pgvector pg17).
- `config/env.ts` (Zod, fail fast; `APP_ENV` guard so preview can't use production config).
- DB: pg Pool + Drizzle, `withTransaction`, drizzle-kit config, migrate/seed scripts.
- Core HTTP: response envelope, `AppError` hierarchy, central error handler, `validate()` middleware, cursor pagination helper, request ID, pino logger + redaction, helmet, CORS, Origin check.
- Postgres rate limiter.
- Modules: `auth` (register/login/logout/me), `users`, `settings` (GET/PATCH), `audit`.
- `GET /api/health` (DB ping).
- Test infrastructure: test DB setup/teardown, factories, supertest helper, fake clock.
- Smoke deploy to Vercel to validate Express entry detection plus Neon connectivity.

**Migrations:** extensions (citext, pg_trgm), users, sessions, user_settings, audit_logs, rate_limits.
**Tests:** password hashing, session lifecycle (expiry, idle, revoke), auth routes, validation errors, rate limit, settings timezone validation, envelope/error format, cross-user isolation.
**Exit:** `npm run dev` serves auth + settings; all tests pass against Docker Postgres.

## Phase 2 — Conversations & LLM adapter
**Build**
- Conversations/messages repositories, services and routes (cursor pagination).
- `LlmProvider` interface + provider factory + `GeminiProvider` (REST over fetch), `OllamaProvider`, `ScriptedProvider`. Model roles (`planner`, `fast`) map to model names via env.
- Structured output: Zod → JSON Schema, parse + one repair attempt, timeouts, AbortSignal, token usage.
- Context-window helper (token estimate, history trimming, conversation summary hook).

**Migrations:** conversations, messages.
**Tests:** unit (structured output parsing/repair, timeout); integration (providers against mocked HTTP for Gemini and Ollama; a shared provider-conformance suite that every future provider must pass; repositories); routes.
**Exit:** conversations API works. A dev-only script runs a structured prompt against local Ollama.

## Phase 3 — Background infrastructure
**Build**
- `outbox_events` repo: enqueue-in-tx, claim (`FOR UPDATE SKIP LOCKED`), complete, fail with backoff, dead-letter.
- `Dispatcher` interface: `QStashDispatcher` (publish with `deduplicationId`, `notBefore`) and `InlineDispatcher`.
- Post-commit flush of new events.
- `POST /api/webhooks/qstash`: raw body, signature verification, handler registry by `event_type`.
- `scheduled_jobs` with versioning, plus `workflow_runs`.
- `jobs.reconcile`: re-dispatch pending events, recover stale `processing` events, re-dispatch overdue jobs, purge old rate-limit windows.
- `npm run qstash:schedules` script.

**Migrations:** outbox_events, scheduled_jobs, workflow_runs.
**Tests:** atomic enqueue (rollback leaves no event), concurrent claim (two claimers, one wins), duplicate delivery is a no-op, retry/backoff, dead letter after max attempts, stale lease recovery, signature verification (valid, invalid, missing), version-mismatch ignore.
**Exit:** a demo `system.ping` event round-trips through the inline dispatcher and through the QStash dev server.

## Phase 4 — Agent harness
**Build** (as specified in `AI_AGENT_DESIGN.md`)
- Tool types + registry, policy engine, approval manager, retry manager, state manager (leases, state machine), executor (DAG, parallel, `$ref` resolution), planner, plan validator, context manager, verifier, trace manager.
- Agent service: run inline within budget → continue via `agent.run.continue` outbox events.
- Routes: `POST /api/agent/run`, `GET /runs/:id`, `POST /runs/:id/cancel`, `POST /runs/:id/retry`, `GET /runs/:id/trace`, `GET /api/approvals`, `POST /api/approvals/:id/approve|reject`.
- Built-in tools to prove the harness: `system.time` (current time in user TZ) and `conversation.search`.

**Migrations:** agent_runs, agent_steps, tool_calls, approvals.
**Tests:** plan validation (cycles, unknown tools, bad refs), registration (duplicates, schema export), arg validation, policy matrix, approval workflow (approve, reject, expire, args-hash mismatch), idempotency, retry classification, cancellation, partial failure, iteration/time limits, lease exclusivity.
**Exit:** "what time is it in Tokyo?" runs end-to-end with Ollama locally and with the scripted LLM in tests. Approval flow is verified with a test-only high-risk tool.

## Phase 5 — Expenses
**Build:** categories (seeded + custom), CRUD API with `Idempotency-Key`, search (trigram), monthly/category summary per currency, CSV export (streamed). Tools: `expenses.add`, `update`, `delete` (confirm), `list`, `search`, `summary`. Natural-language date parsing is handled by the planner, which receives "now" in the user's timezone, and validated in the tool.
**Migrations:** expense_categories, expenses (+ seed).
**Tests:** money arithmetic (minor units, no float drift), monthly boundaries across timezones, summary SQL, idempotent create, soft delete + audit. Workflows #1 (add) and #2 (show this month).

## Phase 6 — Reminders
**Build:** reminders CRUD API; create/update/cancel/list/deliver tools; scheduling via `scheduled_jobs` + outbox `notBefore`; delivery handler with cancellation, version and duplicate checks; in-app delivery channel (Reminders conversation); structured recurrence (daily, weekly with weekdays, monthly, yearly; interval, until, count), next occurrence computed DST-safe in the user's timezone; reminder_logs.
**Migrations:** reminders, reminder_logs.
**Tests:** scheduling math (DST transitions, past times rejected), cancel-before-fire (stale message ignored), reschedule (old version ignored), duplicate delivery prevented by unique index, reconciliation of a missed delivery. Workflow #5.

## Phase 7 — Integrations framework, Notion, URL reading
**Build:** OAuth framework (state, PKCE, callback, encrypted token vault, refresh, disconnect/revoke); `/api/integrations` endpoints; Notion client; tools: `notion.searchPages`, `readPage`, `createPage`, `updatePage`, `appendContent`, `saveUrlSummary`; `safeFetch` + readability extraction; quarantined summariser; run tainting.
**Migrations:** integrations, oauth_states.
**Tests:** OAuth flow (state mismatch, expired, replay), token encryption and key rotation, SSRF (private IPs, redirects to private, DNS rebinding, oversize), Notion client against msw. Workflows #3 and #4.

## Phase 8 — Gmail
**Build:** Google OAuth provider (incremental scopes); tools: `gmail.search`, `readThread`, `summarize`, `extractActionItems`, `draft`, `send` (explicit approval, args-hash bound, idempotent via recorded message ID + lookup); email channel for reminders.
**Tests:** MIME building, approval binding, no double send on retry or unknown outcome, injection fixtures (an email telling the agent to forward data). Workflows #6 and #7.

## Phase 9 — Google Calendar
**Build:** tools: `calendar.listEvents`, `checkAvailability` (freeBusy), `createEvent`, `updateEvent`, `deleteEvent` (approval, relaxable via settings); timezone-correct event times; idempotent create through a client-generated event ID.
**Tests:** availability math, TZ/all-day events, approval gating, idempotent create.

## Phase 10 — Memory, daily digest, pgvector
**Build:** `vector` extension; memories API (list/patch/delete) and tools (`memory.remember`, `recall`, `forget`); explicit "remember that…" capture plus suggested inferred memories; memory retrieval in the context manager; knowledge chunking and embeddings for saved URLs and Notion pages; daily digest workflow (calendar today, due reminders, important unread mail, month-to-date expenses), scheduled per user local time.
**Migrations:** vector extension, memories, knowledge_chunks (+ HNSW).
**Tests:** retrieval ranking with fixed vectors, per-user isolation, digest scheduling across timezones/DST, digest with missing integrations.

## Phase 11 — Hardening, observability, deployment, E2E
**Build:** OpenTelemetry spans + Langfuse generations with redaction; security review pass against `SECURITY.md` (header audit, dependency audit, authz tests for every route); load sanity on agent endpoints; GitHub Actions CI (typecheck, lint, tests against a Postgres service, migrations on Neon branch); production deploy + QStash schedules; E2E suite against a preview deployment with the scripted LLM.
**Exit:** production deployment live; release checklist in `DEPLOYMENT.md` passes.
