# Jarvis — Personal AI Operating Assistant (Backend)

Node.js + Express 5 + TypeScript + PostgreSQL (Neon) + Drizzle backend with a
custom AI agent harness, a tool registry, a policy/approval engine and a
transactional outbox (QStash delivery).

Status: **Phase 10 complete** (foundation, auth, conversations, LLM layer, outbox + scheduled jobs, agent harness, expenses, reminders, integrations + Notion + web reading, Gmail, Calendar, memory + digest + semantic search). See [docs/TASKS.md](docs/TASKS.md).

## Quick start

```bash
cp .env.example .env     # defaults work for local dev
npm install
npm run db:up            # Postgres 17 + pgvector in Docker on localhost:5434
npm run db:migrate
npm run dev              # http://localhost:3000/api/health
npm test                 # uses the jarvis_test database
npm run llm:smoke        # one structured prompt against LLM_PROVIDER (Ollama or Gemini)
```

## API (so far)

| Method | Path | Auth |
|---|---|---|
| GET | /api/health | — |
| POST | /api/auth/register | — (body `client: "native"` returns a bearer token) |
| POST | /api/auth/login | — |
| POST | /api/auth/logout | session |
| GET | /api/auth/me | session |
| POST | /api/auth/change-password | session |
| GET / PATCH | /api/users/me | session |
| GET / PATCH | /api/settings | session |
| POST / GET | /api/conversations | session |
| GET | /api/conversations/:id | session |
| POST | /api/agent/run | session (`Idempotency-Key` optional; 200 done/awaiting approval, 202 in progress) |
| GET | /api/agent/runs/:id | session |
| GET | /api/agent/runs/:id/trace | session |
| POST | /api/agent/runs/:id/cancel | session |
| POST | /api/agent/runs/:id/retry | session |
| GET | /api/approvals | session (`?status=pending`) |
| POST | /api/approvals/:id/approve | session |
| POST | /api/approvals/:id/reject | session |
| POST / GET | /api/expenses | session (`Idempotency-Key`; filters `period, from, to, category, q, currency, minAmount, maxAmount`) |
| GET / PATCH / DELETE | /api/expenses/:id | session |
| GET | /api/expenses/summary | session (`period` or `from`/`to`; default this month) |
| GET | /api/expenses/export | session (CSV) |
| GET / POST | /api/expenses/categories | session |
| POST / GET | /api/reminders | session (`Idempotency-Key`; `?status=scheduled\|all…&period=`) |
| GET / PATCH | /api/reminders/:id | session (GET includes delivery logs) |
| DELETE | /api/reminders/:id | session (cancels; returns the reminder) |
| GET | /api/integrations | session |
| GET | /api/integrations/:provider/connect | session (`?returnTo=&redirect=1`) |
| GET | /api/integrations/:provider/callback | session (OAuth redirect target) |
| PATCH / DELETE | /api/integrations/:provider | session |
| GET / POST | /api/memories | session |
| PATCH / DELETE | /api/memories/:id | session |
| GET | /api/digest/preview | session |
| POST | /api/webhooks/qstash | QStash signature |
| GET | /api/conversations/:id/messages | session (`?order=asc\|desc&limit&cursor`) |


## Documentation
- [Requirements](docs/REQUIREMENTS.md)
- [Architecture](docs/ARCHITECTURE.md)
- [AI agent design](docs/AI_AGENT_DESIGN.md)
- [Database design](docs/DATABASE_DESIGN.md)
- [Security](docs/SECURITY.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md)
- [Task checklist](docs/TASKS.md)
