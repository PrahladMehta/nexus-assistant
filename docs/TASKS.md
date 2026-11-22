# Task Checklist

Legend: `[ ]` todo · `[~]` in progress · `[x]` done (real implementation + tests passing)

## Phase 0 — Architecture & docs
- [x] REQUIREMENTS.md
- [x] ARCHITECTURE.md
- [x] AI_AGENT_DESIGN.md
- [x] DATABASE_DESIGN.md
- [x] SECURITY.md
- [x] DEPLOYMENT.md
- [x] IMPLEMENTATION_PLAN.md
- [x] TASKS.md
- [x] .env.example
- [x] Architecture approved by user

## Phase 1 — Foundation & auth
- [x] git init, package.json, tsconfig (strict, ESM/NodeNext), ESLint/Prettier, Vitest config
- [x] docker-compose (pgvector pg17 on host port 5434) + `jarvis_test` database
- [x] `config/env.ts` with Zod + APP_ENV/VERCEL_ENV isolation guard
- [x] DB client (pg Pool, Drizzle), transactions via `db.transaction`, drizzle-kit config
- [x] Scripts: `db:up`, `db:generate`, `db:migrate`, `dev`, `build`, `start`, `test`, `typecheck`, `lint`
- [x] Core: envelope, AppError hierarchy, error handler, parse helpers, cursor pagination, requestId, pino + redaction
- [x] Security middleware: helmet, CORS allowlist, Origin check, 100 kB body limit
- [x] Postgres rate limiter + middleware (login, register, per-user API)
- [x] Migrations: extensions (citext, pg_trgm), users, sessions, user_settings, audit_logs, rate_limits
- [x] Auth module: register, login, logout, me, change-password (argon2id, hashed session tokens, cookie + bearer)
- [x] Users module: GET/PATCH /api/users/me
- [x] Settings module: GET/PATCH with IANA timezone, locale, currency validation
- [x] Audit service
- [x] `GET /api/health`
- [x] Tests: 69 passing (unit + integration against Postgres)
- [ ] Vercel smoke deploy (Express entry + Neon) — blocked: needs Vercel CLI login + Neon project (user action)
- [x] Phase 1 report

## Phase 2 — Conversations & LLM adapter
- [x] Migration: conversations, messages (strict `seq` ordering)
- [x] Conversations module (create, list, get, messages; cursor pagination; ownership checks)
- [x] `appendMessage` (row-locked, transactional) + `recentHistory` + system conversations (reminders/digest)
- [x] LlmProvider interface + factory; Gemini, Ollama, Scripted providers
- [x] Provider conformance test suite (reused by any future provider)
- [x] LlmClient: structured output (Zod → JSON Schema, repair retry), timeouts, abort, retries/backoff, usage, call records
- [x] Token estimate + history window fitting
- [x] `npm run llm:smoke` dev script
- [ ] Live check against Gemini / Ollama — needs GEMINI_API_KEY or a running Ollama (user action)
- [x] Tests (129 passing) + phase report

## Phase 3 — Background infrastructure
- [x] Migration: outbox_events (+ dispatch_count), scheduled_jobs, workflow_runs
- [x] Outbox repository (enqueue in tx, claim SKIP LOCKED, complete, retry/backoff, dead letter, stale recovery)
- [x] Dispatchers: QStash (dedup id, notBefore, retries), Inline (local), Recording (tests); post-commit flush
- [x] Event processor (handler registry, payload validation, timeouts, PermanentJobError, onDead + audit)
- [x] `/api/webhooks/qstash` with raw-body signature verification (current + next key) + audit of bad signatures
- [x] Scheduled jobs with versioning (reschedule/cancel make old deliveries stale), recurring jobs, workflow_runs
- [x] Reconciliation (stale leases, undispatched, lost deliveries, overdue jobs, purges)
- [x] `qstash:schedules` and `jobs:reconcile` scripts; `system.ping` probe
- [ ] Live round trip through real QStash — needs QSTASH_TOKEN + signing keys and a public URL (user action)
- [x] Tests (164 passing) + phase report

## Phase 4 — Agent harness
- [x] Migration: agent_runs, agent_steps, tool_calls, approvals (+ messages.agent_run_id FK)
- [x] Tool types + registry (+ JSON Schema catalog, registration checks)
- [x] Policy engine (+ user overrides, relaxable, taint escalation, integration/permission deny)
- [x] Approval manager (args-hash binding, expiry, confirm vs approve, audit)
- [x] Retry handling (tool error classes, idempotent-only retries, unknown outcome, idempotency keys)
- [x] State manager (leases, state machine, cancellation incl. in-flight abort, run deadline)
- [x] Executor (DAG, parallel batches, $ref resolution, timeouts, tool-call budget)
- [x] Planner + plan validator + context manager (untrusted-content quarantine)
- [x] Verifier + final response composer (claims check, templated fallback)
- [x] Trace (steps, tool calls, approvals, LLM usage) via GET /runs/:id/trace
- [x] Agent service (inline budget → outbox continuation, checkpoint/resume, reconcile extension)
- [x] Agent + approvals routes (idempotency key, 200/202, per-user run rate limit)
- [x] Built-in tools: system.time, conversation.search
- [x] Tests: 218 passing (23 unit + 31 workflow for the agent)
- [ ] Live run against Gemini/Ollama — needs GEMINI_API_KEY or Ollama (user action)
- [x] Phase report

## Phase 5 — Expenses
- [x] Migrations: expense_categories, expenses (+ built-in category seed, trigram search index)
- [x] Money handling in integer minor units with per-currency precision (no floats)
- [x] Expenses module: CRUD (soft delete + audit), Idempotency-Key, filters/search/pagination, summary, streamed CSV export, custom categories
- [x] Time-zone-correct periods (this_month, last_week, …) and local dates
- [x] Tools: expenses.add (verified, idempotent), update, delete (confirm, readable summary), list, search, summary
- [x] Tests: 261 passing, incl. workflow #1 (add) and #2 (show this month)
- [x] Phase report

## Phase 6 — Reminders
- [x] Migration: reminders, reminder_logs (exactly-once delivery index)
- [x] Reminders module: create (Idempotency-Key), list (status/period, keyset), get (+ logs), update/reschedule, cancel (audit)
- [x] Scheduling via scheduled_jobs (+ outbox/QStash notBefore); stale deliveries ignored after reschedule/cancel
- [x] Delivery: in-app channel (Reminders conversation) in the same transaction as the delivery claim; channel interface for email (Phase 8)
- [x] Recurrence: daily/weekly(weekdays)/monthly/yearly, interval/until/count, DST-safe, anchor-based, skip missed
- [x] Tools: reminders.create (auto; confirm if time was inferred), update, cancel (confirm), list, deliverNow
- [x] Tests: 285 passing, incl. workflow #5 (create a reminder) and cancel/reschedule/duplicate/reconcile races
- [x] Phase report

## Phase 7 — Integrations + Notion + URL reading
- [x] Migration: integrations, oauth_states
- [x] AES-256-GCM SecretBox with versioned keys + owner-bound associated data; lazy re-encryption on rotation
- [x] OAuth framework: hashed one-time state bound to the session user, PKCE support, returnTo allowlist, code exchange, locked refresh, disconnect/revoke, settings (default Notion parent)
- [x] /api/integrations endpoints (list, connect, callback, patch, delete)
- [x] safeFetch: DNS check of every address, IP pinning, re-validated redirects, size/time/content-type limits, IPv4-mapped IPv6
- [x] Readability extraction + quarantined (tool-less) summariser; run tainting
- [x] Notion client (Markdown ⇄ blocks, 2000-char/100-block limits, error mapping, 401 → reconnect)
- [x] Tools: notion.searchPages, readPage, createPage, updatePage (trash = confirm), appendContent, saveUrlSummary; web.read
- [x] Tests: 334 passing, incl. workflows #3 (Notion note) and #4 (URL → summary → Notion)
- [ ] Live Notion connection — needs NOTION_CLIENT_ID/SECRET and a public redirect URL (user action)
- [x] Phase report

## Phase 8 — Gmail
- [x] Google OAuth provider (PKCE, offline access, id_token email, form token auth, revoke)
- [x] Gmail service: search, thread reading (plain text / HTML fallback), drafts, send; error mapping (401 → reconnect, 403 scope)
- [x] Safe MIME builder (header-injection proof, RFC 2047, base64 UTF-8, reply headers)
- [x] Idempotent drafts/sends via deterministic Message-ID + lookup (lost responses never double-send)
- [x] Tools: gmail.search, readThread, summarize, extractActionItems (quarantined), draft (auto), send (explicit approval, max 3/run)
- [x] Email reminder channel (to the user's own address), per-channel savepoints so one failing channel doesn't block others
- [x] Tests: 351 passing, incl. workflows #6 (draft without sending) and #7 (approval before sending)
- [ ] Live Gmail — needs GOOGLE_CLIENT_ID/SECRET, consent screen test users, public redirect (user action)
- [x] Phase report

## Phase 9 — Calendar
- [x] Shared Google API client (one error policy for Gmail + Calendar)
- [x] Calendar service: list (single events, user zone), get, freeBusy-based availability, create/update/delete
- [x] Free-slot computation per local day (working hours, weekends, DST-safe)
- [x] All-day vs timed events (Google's exclusive all-day end handled both ways), offset validation, 14-day cap
- [x] Idempotent create via client-generated event id (409 → existing), idempotent delete (410 = done)
- [x] Tools: calendar.listEvents, checkAvailability, createEvent/updateEvent/deleteEvent (approval, relaxable, readable summaries, taint escalation)
- [x] Tests: 365 passing
- [x] Phase report

## Phase 10 — Memory, digest, pgvector
- [x] Migrations: vector extension, memories, knowledge_chunks (HNSW cosine indexes)
- [x] Embedding providers (Ollama nomic-embed-text / Gemini gemini-embedding-001 @768, normalised); failures never block saves; reconcile backfills
- [x] Memories: remember (dedupe by text + similarity), relevant (pinned + semantic, text fallback), list/update/forget; /api/memories (GET/POST/PATCH/DELETE)
- [x] Memories injected into the planner prompt; secrets refused; memory writes need confirmation in tainted runs (confirmIfTainted)
- [x] Knowledge chunks: chunking with overlap, per-source re-index, semantic search; saved URL summaries + created notes indexed
- [x] Tools: memory.remember, memory.recall, memory.forget (confirm), knowledge.search
- [x] Daily digest: calendar, reminders, unread email, spending; deterministic (no LLM); per-user recurring job at local time (DST-safe); in-app once per day + optional email; /api/digest/preview
- [x] Tests: 378 passing
- [x] Phase report

## Phase 11 — Hardening & deployment
- [x] OpenTelemetry tracing (HTTP, agent run, tool, LLM spans; correlation context; OTLP export; flush on Vercel)
- [x] Langfuse export of LLM call metadata (no content; pseudonymous users)
- [x] Route-by-route authz test (43 protected endpoints), no-store caching, header checks
- [x] Least-privilege DB role script (append-only audit log), verified locally
- [x] Dependency audit (prod: 0; dev: 4 moderate in drizzle-kit's bundled esbuild — not used at runtime)
- [x] GitHub Actions CI (typecheck, lint, format, tests with pgvector Postgres, build, audit) + production migrations job
- [x] E2E smoke script (`npm run e2e`), passing against a locally running build
- [ ] Production deploy (Vercel + Neon + QStash + OAuth apps + LLM key) — needs your accounts and secrets
- [ ] E2E against a preview/production URL with a live LLM (`E2E_RUN_AGENT=1`) — after deploy
- [x] Final report
