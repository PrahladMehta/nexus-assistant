# Requirements — Jarvis Personal AI Operating Assistant (Backend)

## 1. Purpose

A backend that takes natural-language commands, works out what the user wants,
plans a sequence of tool calls, enforces permissions and approvals, executes
the plan reliably (including multi-step, dependent and parallel steps),
verifies the outcome, and returns a clear answer — with a full audit trail.

The core deliverable is a **reusable agent harness + tool system**. Domain
modules (expenses, reminders, Notion, Gmail, Calendar, memory, digest) are
plugged into that harness as tools.

## 2. Technology decisions

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node.js 22 LTS+ (24 on Vercel), TypeScript strict, ESM | |
| HTTP framework | **Express 5** | Replaces Next.js App Router from the original brief (user decision). Express 5 forwards rejected promises to the error handler natively. |
| Database | PostgreSQL 17 — **Neon** in cloud, Docker (`pgvector/pgvector:pg17`) locally | Same `pg` driver everywhere |
| ORM / migrations | Drizzle ORM + drizzle-kit (SQL migrations committed) | Hand-written SQL for extensions, partial/HNSW indexes |
| Validation | Zod 4 | Also generates JSON Schema for LLM structured output and tool specs |
| Background work | PostgreSQL transactional outbox + **Upstash QStash** | No Redis, BullMQ, Kafka or always-on worker |
| LLM (local) | Ollama | |
| LLM (production) | **Google Gemini** (REST API over `fetch`) | Behind a provider-agnostic adapter; other providers (Anthropic, OpenAI, …) can be added later as one file each |
| Embeddings | Ollama `nomic-embed-text` (local) / Gemini `gemini-embedding-001` with `outputDimensionality: 768` (prod), both 768-dim | pgvector |
| Passwords | Argon2id (`@node-rs/argon2`) | |
| Logging | pino with redaction | |
| Observability | OpenTelemetry + Langfuse | DB traces from Phase 4; OTel/Langfuse export in Phase 11 |
| Testing | Vitest + supertest + msw (HTTP mocks) | Real Postgres for integration tests |
| Deployment | Vercel (Express zero-config, Fluid Compute) | Portable to any Node host |

Explicitly **not** used initially: Redis, BullMQ, Kafka, in-memory timers,
long-running worker processes.

## 3. Functional requirements

### 3.1 Auth & users
- Register, login, logout, current user.
- Opaque session tokens (HttpOnly cookie, or `Authorization: Bearer` for non-browser clients).
- Session expiry, revocation, sliding renewal.
- Change password (revokes all other sessions); profile display name (`PATCH /api/users/me`).
- `REGISTRATION_ENABLED=false` closes sign-up on a personal deployment after the owner registers.

### 3.2 Settings
- Timezone (canonical IANA `Area/City` or `UTC`; ambiguous abbreviations like `IST` are rejected), locale, default currency, digest preferences, per-tool policy overrides (only where a tool allows it).

### 3.3 Conversations & messages
- Create/list/get conversations; paginated message history.
- Every agent run is attached to a conversation and a user message.

### 3.4 Agent
- `POST /api/agent/run` accepts a natural-language command.
- Lifecycle: load context → understand intent → structured plan → validate → select tools → validate args → policy check → approval if required → execute → persist state per step → process results → dependent/parallel continuation → verify → trace → respond.
- Iteration limits, time limits, cancellation, retries, partial-failure handling.
- Clients get results by polling; streaming (SSE) is optional later.

### 3.5 Tools (initial)
- **Notion:** search pages, read page, create page, update page, append content, save URL + summary.
- **Expenses:** add, update, delete, list, search, summary.
- **Reminders:** create, update, cancel, list, deliver.
- **Gmail:** search, read thread, summarize, extract action items, draft, send (explicit approval only).
- **Calendar:** list events, check availability, create, update, delete.
- **Memory** (Phase 10): remember, recall, forget.

### 3.6 Policy (initial defaults)

| Action | Policy |
|---|---|
| Read Notion pages | auto |
| Create Notion notes | auto |
| Read Gmail | auto (after integration authorized) |
| Draft email | auto |
| **Send email** | **explicit approval** (cannot be relaxed) |
| Add / update expense | auto |
| **Delete expense** | **confirmation** |
| Create reminder | auto when details are unambiguous, otherwise clarify |
| **Cancel reminder** | **confirmation** |
| Read calendar | auto |
| **Create/update/delete calendar event** | **approval** (user may relax later) |

### 3.7 Background processing
- Reminders delivered at the scheduled time; cancellation and rescheduling respected even if a stale message arrives.
- Agent runs that pause (approval, long work) resume via the outbox.
- Daily digest per user at a local time.
- Periodic reconciliation repairs anything missed.

### 3.8 API
All endpoints listed in the brief (auth, conversations, agent, approvals,
expenses, reminders, integrations, settings, memories, QStash webhook), plus
`GET /api/health`. Consistent envelope, central error handling, cursor
pagination, Zod validation.

## 4. Non-functional requirements

- **Correctness of side effects:** no duplicate emails/events/expenses on retry (idempotency keys on every external or user-visible write).
- **Durability:** run state persisted after every step; a crashed invocation can be resumed from the DB.
- **Security:** see `SECURITY.md`. The LLM never sees secrets and can never bypass server-side authorization.
- **Serverless fit:** every request finishes within a bounded budget; long work is checkpointed and continued via QStash.
- **Testability:** all external services and the LLM are injectable and mocked in automated tests.
- **Extensibility:** adding a tool = one file defining it + registering it; no changes to the harness.
- **Environment isolation:** local, preview and production use separate databases, QStash signing keys, OAuth apps/redirects and encryption keys.

## 5. Assumptions (change these if wrong)

1. **Multi-user capable, single-tenant usage.** The system supports registration, and every row is scoped by `user_id`. There are no organizations or sharing.
2. **Reminder delivery channel:** in-app first. A message lands in a dedicated "Reminders" conversation, and the client polls or gets notified. Email delivery via Gmail is added in Phase 8. Push/Telegram are future channels behind the same interface.
3. **Notion auth:** Notion public OAuth integration (per-user), not an internal token.
4. **Google:** one OAuth connection covers Gmail and Calendar, with incremental scopes.
5. **No frontend in scope.** API only. CORS is configured for one known frontend origin.
6. **Money:** amounts stored as `NUMERIC(14,2)` with an ISO-4217 currency. Summaries are per currency; there is no FX conversion in v1.
7. **Hosted LLM:** Google Gemini. Model names are config, not code. Swapping or adding a provider means writing one adapter file and changing `LLM_PROVIDER`; the harness does not change.
