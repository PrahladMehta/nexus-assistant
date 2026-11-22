# Deployment

## Environments

| Env | App | Database | QStash | OAuth apps | Encryption keys |
|---|---|---|---|---|---|
| local | `npm run dev` (tsx watch) | Docker `pgvector/pgvector:pg17` | Inline dispatcher, or `npx @upstash/qstash-cli dev` | dev OAuth clients (localhost redirect) | dev keys |
| test | Vitest | Docker Postgres, separate DB `jarvis_test` | Inline dispatcher | mocked (msw) | fixed test key |
| preview | Vercel Preview | Neon **branch per preview** (Neon ↔ Vercel integration) | Preview QStash token / signing keys | preview OAuth clients | preview keys |
| production | Vercel Production | Neon main branch | Production QStash | production OAuth clients | production keys |

## Local development

```bash
docker compose up -d          # postgres (pgvector) on :5434
cp .env.example .env          # fill values
npm install
npm run db:migrate
npm run dev                   # http://localhost:3000
# optional
ollama pull qwen3:8b && ollama pull nomic-embed-text
npx @upstash/qstash-cli dev   # local QStash, set QSTASH_URL accordingly
```

## Vercel

- Express runs natively on Vercel: `src/index.ts` default-exports the Express app. A smoke deploy happens in Phase 1 to confirm entry-point detection before more is built on it.
- Runtime: Node.js 24, Fluid Compute. `maxDuration` is 300 s for `/api/agent/*` and `/api/webhooks/qstash`.
- The DB pool is small (`max: 5`) and registered with `attachDatabasePool` from `@vercel/functions`, so idle connections are released when instances suspend.
- Use Neon's **pooled** connection string for the app (`DATABASE_URL`) and the **direct** one for migrations (`DATABASE_URL_UNPOOLED`).
- Migrations run in CI before promotion (GitHub Action: `npm run db:migrate` against the target branch). They are never run at runtime.

## QStash setup

1. Create the QStash project and copy `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` per environment.
2. Set `PUBLIC_BASE_URL`. The webhook URL is `${PUBLIC_BASE_URL}/api/webhooks/qstash`.
3. Set `JOB_DISPATCHER=qstash`; config refuses `inline` in preview and production.
4. `npm run qstash:schedules` idempotently creates or updates the schedules:
   - `jarvis-jobs-reconcile` every 5 min, with body `{"kind":"reconcile"}`
   - Daily digests don't need a global tick: each user gets a recurring scheduled job (`digest:<userId>`) at their local time.
5. For a one-off repair or a debugging session, run `npm run jobs:reconcile` against `DATABASE_URL`.
6. Preview deployments: either disable schedules or point them at a stable preview alias. Deployment Protection needs a bypass header for QStash; see Vercel's protection-bypass docs.

## OAuth apps

- **Notion:** public integration with redirect `${PUBLIC_BASE_URL}/api/integrations/notion/callback`. Set `NOTION_CLIENT_ID` and `NOTION_CLIENT_SECRET`. Without them the Notion tools stay hidden and `/connect` returns 503.
- **Encryption keys:** `ENCRYPTION_KEYS=v1:<base64 32 bytes>` with `ENCRYPTION_KEY_CURRENT=v1`, using different keys per environment.
  - To rotate, add `v2:…` and set `ENCRYPTION_KEY_CURRENT=v2`. Tokens are re-encrypted lazily on next use.
  - Keep `v1` until every row has been rotated.
- **Google:** OAuth client (Web) with `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`. Scopes requested: `openid email gmail.readonly gmail.compose gmail.send calendar.events`; Calendar is requested up front so Phase 9 doesn't need a second consent. Access is offline with PKCE. Redirect `${PUBLIC_BASE_URL}/api/integrations/google/callback`. Sensitive scopes need Google verification before a public launch; personal use works in Testing mode with listed test users.

## CI/CD

- `.github/workflows/ci.yml`:
  - **test job:** typecheck, lint, Prettier check, all tests against a `pgvector/pgvector:pg17` service, build, and `npm audit --omit=dev --audit-level=high`.
  - **migrate-production job:** runs on pushes to `main` after the tests pass. It applies migrations using the `DATABASE_URL_UNPOOLED` secret in the `production` environment, and is skipped if that secret isn't set.
- **Vercel** builds and deploys on push through its Git integration. Migrations run in CI, never in the build or at runtime.
- **Least-privilege runtime role:**
  - Run `psql "$DATABASE_URL_UNPOOLED" -v app_password="'…'" -f scripts/sql/least-privilege.sql` once per environment.
  - Then set `DATABASE_URL` to the pooled URL for `jarvis_app`.
- **E2E smoke test after each deploy:** `E2E_BASE_URL=https://<deployment> npm run e2e`. Add `E2E_RUN_AGENT=1` once an LLM key is configured.
  - Registration must be enabled on the target.
  - For production, run it once before you set `REGISTRATION_ENABLED=false`, or run it against a preview.

## Observability

- **Logs:** pino JSON goes to Vercel logs, with headers and secrets redacted. Every line carries the request id.
- **Traces:**
  - Set `OTEL_EXPORTER_OTLP_ENDPOINT` (and optionally `OTEL_EXPORTER_OTLP_HEADERS=key=value,…` and `OTEL_SERVICE_NAME`) to export spans over OTLP/HTTP to any backend (Grafana, Honeycomb, Datadog, …).
  - Spans: `HTTP <METHOD> <route>`, `agent.drive`, `tool.<name>` and `llm.generate`, with token counts. They are correlated by request and run id and carry no user content.
  - On Vercel, spans are flushed after the response (`waitUntil`).
- **LLM analytics:** set `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` (and `LANGFUSE_BASE_URL` if self-hosted).
  - One trace is sent per agent run, with one generation per model call: model, tokens, latency and status.
  - Prompts and outputs are never exported, and users are pseudonymised.

## Release checklist

1. CI green: typecheck, lint, unit, integration, workflow tests.
2. Migrations applied to the target Neon branch.
3. Env vars present (the app fails fast at boot if any are missing).
4. QStash schedules exist and signing keys match.
5. Smoke test: `/api/health`, register/login, one agent run, one reminder delivered.
