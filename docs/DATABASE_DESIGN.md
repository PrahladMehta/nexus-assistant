# Database Design

PostgreSQL 17 (Neon in cloud, `pgvector/pgvector:pg17` locally), Drizzle ORM.

## Conventions

- Primary keys: `uuid DEFAULT gen_random_uuid()`.
- Timestamps: `timestamptz`. `created_at` / `updated_at` default `now()`; `updated_at` is maintained by the repository layer.
- Money: `numeric(14,2)` + `char(3)` ISO-4217 currency. Read as string and handled in code as integer minor units (bigint), never JS floats.
- Flexible data (plans, tool args/outputs, metadata): `jsonb`.
- Every user-owned table has `user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE`, and every repository query filters by it.
- Enums: Postgres enums for small, stable sets; `text` + CHECK where values may grow.
- Soft delete (`deleted_at`) for expenses and memories, so deletes are auditable and reversible.
- Extensions: `citext`, `pg_trgm`, `vector`.
- Migrations: `drizzle-kit generate` produces SQL in `src/db/migrations/`, which is reviewed and committed. Custom SQL covers extensions, partial indexes and HNSW. Migrations run in CI/deploy (`npm run db:migrate`), **never** on function cold start.

## Entity overview

```
users ─┬─ sessions
       ├─ user_settings (1:1)
       ├─ integrations ── oauth_states
       ├─ conversations ── messages
       │        └── agent_runs ─┬─ agent_steps ── tool_calls
       │                        └─ approvals
       ├─ memories
       ├─ expense_categories ── expenses
       ├─ reminders ── reminder_logs
       │      └── scheduled_jobs ── outbox_events (via aggregate)
       ├─ workflow_runs
       ├─ knowledge_chunks (pgvector)
       └─ audit_logs
rate_limits (keyed, not user-owned)
```

## Tables

### Phase 1 — foundation

**users**
| column | type | notes |
|---|---|---|
| id | uuid pk | |
| email | citext unique not null | |
| password_hash | text not null | argon2id |
| display_name | text | |
| status | enum `user_status` (active, disabled) | |
| created_at, updated_at | timestamptz | |

**sessions**
| column | type | notes |
|---|---|---|
| id | uuid pk | |
| user_id | uuid fk → users | cascade |
| token_hash | bytea unique not null | SHA-256 of the 32-byte random token; the raw token is never stored |
| expires_at | timestamptz not null | absolute expiry (30 d) |
| last_seen_at | timestamptz | sliding idle expiry (7 d), updated at most once per minute |
| revoked_at | timestamptz | |
| ip | inet, user_agent text | audit |
| created_at | timestamptz | |
Indexes: `(user_id)`, `(expires_at)`.

**user_settings** (pk = user_id)
`timezone text default 'UTC'` (validated IANA), `locale text default 'en-IN'`,
`default_currency char(3) default 'INR'`, `digest_enabled bool default false`,
`digest_local_time time default '08:00'`, `digest_channels text[]`,
`policy_overrides jsonb default '{}'`, `llm_preferences jsonb default '{}'`, `updated_at`.

**audit_logs** (append-only)
`id, user_id (nullable fk, set null), actor_type enum(user, agent, system), actor_id text,
action text ('expense.deleted'), resource_type text, resource_id text, run_id uuid null,
approval_id uuid null, request_id text, ip inet, user_agent text, metadata jsonb (redacted), created_at`.
Indexes: `(user_id, created_at desc)`, `(resource_type, resource_id)`.
In production the app role has INSERT/SELECT only (no UPDATE/DELETE grant).

**rate_limits**
`key text, window_start timestamptz, count int, PRIMARY KEY (key, window_start)`.
Fixed-window counter updated with `INSERT … ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count`.
The reconciliation job deletes old windows.

### Phase 2 — conversations

**conversations**: `id, user_id, title, summary text, summarized_until_message_id uuid,
kind enum(chat, reminders, digest) default chat, archived_at, last_message_at, created_at, updated_at`.
Index `(user_id, last_message_at desc)`.

**messages**: `id, conversation_id fk cascade, user_id, role enum(user, assistant, system, tool),
content text, content_json jsonb, agent_run_id uuid null, token_count int, created_at`.
Index `(conversation_id, created_at, id)`.

### Phase 3 — background infrastructure

**outbox_events**
| column | type | notes |
|---|---|---|
| id | uuid pk | also used as QStash `deduplicationId` |
| user_id | uuid null | |
| event_type | text | `agent.run.continue`, `reminder.deliver`, `digest.generate`, … |
| aggregate_type, aggregate_id | text, uuid | |
| payload | jsonb | |
| idempotency_key | text unique | prevents duplicate events for the same logical action |
| status | enum (pending, dispatched, processing, completed, failed, dead) | |
| attempts / max_attempts | int / int default 8 | attempts is incremented on claim |
| dispatch_count | int | part of the QStash dedup id `evt-<id>-<n>`: a lost publish retried with the same n is dropped by QStash, while a deliberate re-dispatch (n+1) is delivered |
| available_at | timestamptz | earliest processing time (delays, backoff) |
| locked_by / locked_until | text / timestamptz | claim lease |
| dispatched_at, processed_at | timestamptz | |
| last_error | jsonb | |
| created_at, updated_at | timestamptz | |
Indexes: partial `(available_at) WHERE status IN ('pending','failed')`, partial `(locked_until) WHERE status = 'processing'`.

Claiming:
```sql
UPDATE outbox_events SET status='processing', locked_by=$1, locked_until=now()+interval '5 min',
       attempts = attempts + 1, updated_at = now()
WHERE id IN (
  SELECT id FROM outbox_events
  WHERE id = $2 AND status IN ('pending','dispatched','failed') AND available_at <= now()
  FOR UPDATE SKIP LOCKED)
RETURNING *;
```
If no row comes back, the event is already completed or dead, is claimed by another invocation, or is not yet due. The webhook acknowledges with 200 in every case. An early delivery is re-dispatched for its `available_at`. Handler failures are recorded on the event, which schedules its own retry; only infrastructure errors return 5xx so QStash retries.

**scheduled_jobs**
`id, user_id null, job_type text, payload jsonb, run_at timestamptz, status enum(scheduled, running,
completed, cancelled, failed, dead), version int default 1, attempts, dedupe_key text unique,
last_error jsonb, completed_at, created_at, updated_at`.
Index partial `(run_at) WHERE status IN ('scheduled','running','failed')`.
Delivery is an outbox event `scheduled_job.run` with payload `{jobId, version}` and idempotency key `sj:<id>:v<version>`. Reschedule or cancel bumps `version`, so older deliveries are ignored. A recurring job returns `nextRunAt` and is rescheduled under the same `dedupe_key`.

**workflow_runs** (non-agent workflows: digest, reconciliation, URL ingestion)
`id, user_id null, workflow_type text, trigger enum(schedule, agent, api, system), status enum(running, completed, failed),
input jsonb, output jsonb, error jsonb, scheduled_job_id uuid null, outbox_event_id uuid null, started_at, completed_at`.

### Phase 4 — agent harness

**agent_runs**
| column | type | notes |
|---|---|---|
| id | uuid pk | |
| user_id, conversation_id, user_message_id | uuid fks | |
| status | enum `agent_run_status` | queued, planning, running, awaiting_approval, completed, partially_completed, failed, cancelled, timed_out |
| input | text | the user command |
| current_plan | jsonb | latest validated plan |
| plan_iteration, tool_call_count, attempt | int | |
| tainted | bool default false | untrusted content ingested |
| result | jsonb | verified outcome summary |
| error | jsonb | |
| final_message_id | uuid null | |
| cancel_requested_at | timestamptz | |
| lease_owner / lease_expires_at | text / timestamptz | single-executor guarantee |
| active_ms | int | execution time used. The 10-minute run deadline excludes time spent waiting for approvals |
| llm_usage | jsonb | tokens and cost per model |
| idempotency_key | text | unique `(user_id, idempotency_key)` |
| started_at, completed_at, created_at, updated_at | timestamptz | |
Indexes: `(user_id, created_at desc)`, partial `(status) WHERE status IN ('queued','running','awaiting_approval')`.

**agent_steps**
`id, run_id fk cascade, plan_iteration int, step_key text ('s1'), kind enum(plan, tool, verify, respond),
tool_name text null, purpose text, depends_on text[], args jsonb (raw, may contain $ref),
resolved_args jsonb (redacted), status enum, policy_decision text, approval_id uuid null,
output jsonb, error jsonb, attempt int, llm_meta jsonb (model, tokens, latency), started_at, completed_at, created_at`.
Unique `(run_id, plan_iteration, step_key)`. Index `(run_id, created_at)`.

**tool_calls** (one row per attempt)
`id, run_id, step_id fk, user_id, tool_name, args jsonb, args_hash text,
idempotency_key text, attempt int, status enum(running, succeeded, failed, unknown_outcome),
output jsonb, error jsonb, external_ref text, latency_ms int, started_at, completed_at`.
Unique `(idempotency_key, attempt)`; index `(run_id)`. Before executing, the runner checks for an earlier `succeeded` call with the same key and reuses its output.

Migration 0004 also adds the FK `messages.agent_run_id → agent_runs(id) ON DELETE SET NULL`.

**approvals**
`id, user_id, run_id fk, step_id fk, tool_name, kind enum(confirmation, approval),
status enum(pending, approved, rejected, expired, cancelled), action_summary text, args jsonb,
args_hash text, risk_level text, tainted bool, expires_at, decided_at, decided_by uuid,
decision_reason text, decision_ip inet, decision_user_agent text, created_at, updated_at`.
Indexes: partial `(user_id, created_at desc) WHERE status='pending'`, `(run_id)`.
Deciding uses a conditional update: `UPDATE … WHERE id=$1 AND user_id=$2 AND status='pending' AND expires_at > now()`.

### Phase 5 — expenses

**expense_categories**: `id, user_id null (null = system default), name, slug, created_at`.
Unique `(user_id, slug) NULLS NOT DISTINCT`. Built-in categories (`user_id NULL`) are seeded by migration 0006, so there's no separate seed step: food, groceries, transport, rent, utilities, shopping, health, entertainment, travel, subscriptions, education, other. Custom categories are private to their user.

**expenses**
| column | type | notes |
|---|---|---|
| id | uuid pk | |
| user_id | uuid fk | |
| category_id | uuid fk → expense_categories | |
| amount | numeric(14,2) CHECK (amount > 0) | |
| currency | char(3) | |
| description, merchant, payment_method, notes | text | |
| tags | text[] | |
| spent_at | timestamptz not null | |
| spent_on | date not null | local date in the user's timezone at entry, used for monthly grouping without TZ drift |
| source | enum(api, agent, import) | |
| agent_run_id | uuid null | |
| idempotency_key | text | unique `(user_id, idempotency_key)` |
| deleted_at | timestamptz | |
| created_at, updated_at | | |
Indexes: `(user_id, spent_on desc)` and `(user_id, spent_at desc, id desc)` (keyset pagination), both `WHERE deleted_at IS NULL`; `(user_id, category_id)`; and a GIN trigram index on `description || merchant || notes` (migration 0006, the same expression the search query uses). `CHECK (amount > 0)`.
A date given without a time is stored as local noon, which keeps it away from midnight and DST edges. Summaries group by `spent_on` and never add different currencies together.

### Phase 6 — reminders

**reminders**
`id, user_id, title, notes, due_at timestamptz (next or only occurrence), anchor_at timestamptz (first occurrence),
timezone text, recurrence jsonb null, occurrence_count int, status enum(scheduled, delivered, completed, cancelled),
channels text[] default '{in_app}', last_delivered_at, created_by_run_id uuid null → agent_runs,
idempotency_key text, cancelled_at, created_at, updated_at`.
Indexes: `(user_id, due_at, id)`, partial `(due_at) WHERE status='scheduled'`, unique `(user_id, idempotency_key)`.

`recurrence` is a structured rule rather than RRULE text:
`{ freq: daily|weekly|monthly|yearly, interval, byWeekday?: ISO weekdays 1–7, until?: local date, count? }`.
Occurrences are always computed from `anchor_at` in `timezone`. Daily and weekly keep the wall-clock time across DST. Monthly and yearly clamp to the month end without drifting. Missed occurrences after downtime are skipped, not delivered in a burst.

Scheduling uses `scheduled_jobs` with `dedupe_key = reminder:<id>` and job type `reminder.deliver`. Reschedule and cancel bump the job version, so deliveries already in flight become no-ops.

**reminder_logs**
`id, reminder_id fk, user_id, event enum(created, updated, rescheduled, cancelled, delivered, delivery_failed,
skipped_stale, completed), occurrence_at timestamptz, channel text, details jsonb, created_at`.
**Unique partial** `(reminder_id, occurrence_at, channel) WHERE event='delivered'`. The delivery claim and the channel side effect (for example the in-app message) happen in one transaction, so each occurrence is delivered exactly once per channel.

### Phase 7 — integrations

**integrations**
`id, user_id, provider enum(notion, google), status enum(active, revoked, error), scopes text[],
external_account_id text, external_account_label text, access_token_enc bytea, refresh_token_enc bytea,
token_key_version text, token_expires_at, metadata jsonb (workspace info, `defaultParentPageId`), last_error jsonb,
connected_at, last_refreshed_at, updated_at`.
Tokens are AES-256-GCM encrypted with associated data `userId:provider:access|refresh`. Disconnecting sets status `revoked` and nulls both ciphertexts.
Unique `(user_id, provider)`.

**oauth_states**
`id, user_id, provider, state_hash bytea unique (SHA-256 of the state), code_verifier_enc bytea, key_version text,
return_to text, expires_at (10 min), consumed_at, created_at`. Consumption is a conditional update (one-time use), and the callback also requires the session user to equal `user_id`.

### Phase 10 — memory & knowledge

**memories**
`id, user_id, kind enum(preference, fact, person, instruction), content text, source enum(explicit, inferred),
source_message_id uuid null, confidence numeric(3,2), embedding vector(768) null, embedding_model text,
pinned bool, last_used_at, deleted_at, created_at, updated_at`.
HNSW index `embedding vector_cosine_ops WHERE deleted_at IS NULL`.

**knowledge_chunks** (pgvector reserved for semantic search)
`id, user_id, source_type enum(notion_page, url, email, note), source_id text, source_url text,
chunk_index int, content text, content_hash text, token_count int, embedding vector(768),
embedding_model text, metadata jsonb, created_at`.
Unique `(user_id, source_type, source_id, chunk_index)`. HNSW on `embedding vector_cosine_ops`.
Queries always filter by `user_id` and `embedding_model`.

> The `vector` extension and both tables are created in their phases, but the 768-dim choice is fixed now so local (`nomic-embed-text`) and prod (`gemini-embedding-001` at `outputDimensionality: 768`) match. Vectors from different models are never compared; queries filter on `embedding_model`.

## Transactions

Changes that must happen together run in a single `withTransaction`:
- agent run creation + user message + outbox event
- step completion + tool_call row + next-step state
- approval decision + step state change + outbox continuation + audit log
- expense delete (soft) + audit log
- reminder create/update/cancel + scheduled_job upsert/version bump + outbox event + reminder_log
- integration token refresh (row-locked with `FOR UPDATE` to avoid concurrent refresh races)
