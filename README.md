# Jarvis — Personal AI Operating Assistant (Backend)

Node.js + Express 5 + TypeScript + PostgreSQL (Neon) + Drizzle backend with a
custom AI agent harness, a tool registry, a policy/approval engine and a
transactional outbox (QStash delivery).

Status: **Phase 1 complete** (foundation + auth). See [docs/TASKS.md](docs/TASKS.md).

## Quick start

```bash
cp .env.example .env     # defaults work for local dev
npm install
npm run db:up            # Postgres 17 + pgvector in Docker on localhost:5434
npm run db:migrate
npm run dev              # http://localhost:3000/api/health
npm test                 # uses the jarvis_test database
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


## Documentation
- [Requirements](docs/REQUIREMENTS.md)
- [Architecture](docs/ARCHITECTURE.md)
- [AI agent design](docs/AI_AGENT_DESIGN.md)
- [Database design](docs/DATABASE_DESIGN.md)
- [Security](docs/SECURITY.md)
- [Deployment](docs/DEPLOYMENT.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md)
- [Task checklist](docs/TASKS.md)
