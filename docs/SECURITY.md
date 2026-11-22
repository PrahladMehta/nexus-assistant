# Security

## 1. Threat model (summary)

| Threat | Primary controls |
|---|---|
| Account takeover / session theft | Argon2id, opaque hashed session tokens, HttpOnly + Secure + SameSite cookies, rate-limited login, session revocation |
| CSRF on cookie-authenticated requests | SameSite=Lax + Origin/Referer check on state-changing requests + JSON-only bodies |
| Cross-user data access (IDOR) | `user_id` in every repository query; services verify ownership; tests for each resource |
| Prompt injection via emails, web pages, Notion | Quarantined LLM for untrusted content, tainted-run escalation, code-enforced policy/approvals, no secrets in prompts |
| LLM performing unauthorized actions | Tool registry allowlist, Zod args, policy engine, approvals bound to `args_hash` |
| SSRF via "read this URL" | `safeFetch` (below) |
| OAuth CSRF / code interception | Hashed one-time `state`, PKCE, exact redirect URIs per environment |
| Token leakage at rest | AES-256-GCM encryption with key versioning |
| Forged background jobs | QStash signature verification on raw body; handlers re-validate state |
| Replay/duplicate side effects | Idempotency keys, unique constraints, outbox dedupe |
| Abuse / cost blow-up | Rate limits, per-run tool/iteration caps, timeouts, LLM token caps |
| Secret leakage in logs/traces | Central redaction for pino, audit metadata and trace export |

## 2. Authentication & sessions

- Passwords: Argon2id (memory 19 MiB, t=2, p=1 — OWASP baseline), with 12–128 character length and a common-password check.
- Login errors are generic ("invalid email or password"). Timing is normalised by hashing against a dummy hash for unknown emails.
- Session token: 32 random bytes (base64url). Only its SHA-256 is stored. Cookie: `__Host-sid`, `HttpOnly; Secure; SameSite=Lax; Path=/`. In local dev without HTTPS the name is `sid` without `Secure`.
- Absolute expiry is 30 days and idle expiry 7 days. Logout revokes the session. Password change revokes all sessions.
- `Authorization: Bearer <token>` is accepted for non-browser clients (same token type).

## 3. Authorization

- `requireAuth` middleware resolves the session, and the user ID always comes from the session, never from the request body.
- Repositories take `userId` as a required parameter. There is no "find by id" without it.
- Agent tools call services with the run's `userId`, so the agent has exactly the user's permissions and nothing more.
- Policy and approval checks run in code at execution time (see `AI_AGENT_DESIGN.md` §6).

## 4. Secrets & encryption

- Secrets live only in environment variables, validated at boot. Nothing secret is sent to the client or the LLM.
- OAuth tokens and PKCE verifiers are encrypted with AES-256-GCM, using a random 12-byte IV and a 16-byte tag. Associated data is `userId:provider`, so a ciphertext can't be moved to another user's row.
- `ENCRYPTION_KEYS` holds `v1:<base64 32 bytes>,v2:…`, and `ENCRYPTION_KEY_CURRENT` selects the key for new writes. Old versions still decrypt, which allows lazy re-encryption.
- Preview and production use different keys, databases and OAuth clients.

## 5. Input validation & output safety

- Every route validates params, query and body with Zod (strict objects; unknown keys rejected). Body size limit is 100 kB, or 1 MB for specific endpoints.
- Errors never include stack traces or SQL in responses.
- Queries are Drizzle-parameterised, and raw SQL uses tagged templates only.

## 6. SSRF protection (`safeFetch`)

- Only `http`/`https` on ports 80 and 443.
- DNS is resolved first, and the request is refused if **any** resolved address is private, loopback, link-local, CGNAT, multicast, reserved or IPv4-mapped IPv6 (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, ::1, fc00::/7, fe80::/10, 0.0.0.0/8…).
- The connection is pinned to the validated IP (a custom undici `lookup`), which prevents DNS rebinding.
- Redirects are followed manually (at most 3) and every hop is re-validated.
- Limits: 10 s timeout, 2 MB body, and content type limited to `text/html`, `text/plain` and `application/xhtml+xml`.
- No credentials or cookies are forwarded, and requests use a generic User-Agent.

## 7. Prompt-injection protections

- Untrusted content is processed only by a tool-less "quarantined" LLM call and returned as schema-validated data.
- Untrusted text placed in prompts is wrapped in delimited `<untrusted_content>` blocks, with neutralised delimiters inside.
- Tainted runs escalate any third-party-facing side effect to explicit approval, with a warning shown in the approval.
- Email sending always requires explicit approval of the exact recipients, subject and body (hash-bound). User settings cannot relax it, and there's a cap of 3 sends per run.
- Outgoing MIME is built by our own code. Header values containing CR/LF are rejected (no header injection), addresses are validated, and non-ASCII text is RFC 2047 / base64 encoded.

## 8. Webhooks & OAuth

- QStash: `Receiver.verify({ signature, body: rawBody, url })` using current + next signing keys. The route uses `express.raw()`. Invalid signatures get 401 and are audit-logged.
- OAuth: one-time `state` stored only as a SHA-256 hash (10 min TTL), with PKCE S256 for providers that support it (Notion does not). Redirect URIs are derived from `PUBLIC_BASE_URL`.
  - The callback requires a session, and the state must belong to that same user; this prevents connecting an attacker's account to a victim's session.
  - `returnTo` must be an allowed application origin.
  - Code exchange and refresh errors are logged without response bodies.
  - Concurrent refreshes are serialised with a row lock.
  - A rejected refresh marks the connection `error`, which prompts the user to reconnect.

## 9. Rate limiting

Postgres fixed-window counters (no Redis):
- login: 5/min per (IP, email) pair and 30/min per IP
- register: 5/min per IP
- agent run: 20/min per user
- general API: 300/min per user
- webhooks: no app limit (signature-gated)

Vercel Firewall rules can be added in front for volumetric protection.

## 10. Redaction

One redactor is used by the logger, audit logs, agent traces and Langfuse export. It removes `authorization`, `cookie`, `password`, `*token*`, `secret`, `apiKey` and `code_verifier` keys, and masks email bodies in traces (length plus hash only, unless debug tracing is enabled locally).

## 11. Headers & CORS

`helmet` defaults. CORS allows only `CORS_ORIGINS` with credentials. `x-powered-by` is disabled.

## 12. Timeouts

HTTP server, per-tool, per-LLM call and per-run deadlines (see `AI_AGENT_DESIGN.md` §4). Outbound HTTP always has a timeout.

## 13. Audit logging

Logged events: login/logout/failed login, session revocation, settings changes, integration connect/disconnect, approval decisions, every external side effect (email sent, calendar change, Notion write), expense deletion, reminder cancellation, webhook signature failures, and dead-lettered jobs.

## 14. Phase 11 security review (results)

| Area | Status | Evidence |
|---|---|---|
| Every non-public endpoint needs a session | ✅ | `tests/integration/hardening.test.ts` covers 43 protected endpoints and expects 401 for each |
| Cross-user access (IDOR) | ✅ | Per-module isolation tests (conversations, expenses, reminders, approvals, memories, integrations) |
| API responses are not cacheable | ✅ | `Cache-Control: no-store` on all `/api/*` responses |
| Security headers | ✅ | helmet defaults, `x-powered-by` off; checked by the E2E smoke test |
| Secrets never reach client, LLM or logs | ✅ | Token tests (encrypted at rest, absent from responses and prompts); pino redaction; span attributes carry no content (tested) |
| Third-party telemetry | ✅ | Langfuse receives metadata only (model, tokens, latency, status) with a pseudonymous user id; no prompts or outputs (tested) |
| Prompt injection | ✅ | Quarantined analysis, taint escalation for third-party actions and memory writes, approval binding to argument hashes (tested for web, email, calendar, memory) |
| SSRF | ✅ | Private/reserved ranges, IPv4-mapped IPv6, rebinding, redirects (unit-tested and checked live) |
| Least-privilege DB role | ✅ | `scripts/sql/least-privilege.sql` (no DDL; `audit_logs` append-only; verified locally: UPDATE is denied) |
| Dependency audit | ✅ prod / ⚠️ dev | `npm audit --omit=dev`: 0 issues. Dev only: 4 moderate in an esbuild copy inside drizzle-kit, affecting esbuild's dev server, which we don't use |
| Webhook replay | Accepted risk | A signature is valid for about 5 minutes; handlers are idempotent and re-read state |
| Rate limits | ✅ | Postgres counters for login, register, API and agent runs. Add Vercel Firewall rules for volumetric attacks |
