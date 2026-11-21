import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, sessions, users } from '../../src/db/schema/index.js';
import { hashSessionToken } from '../../src/core/security/session-token.js';
import {
  STRONG_PASSWORD,
  bearer,
  createTestContext,
  registerUser,
  uniqueEmail,
} from '../helpers/test-app.js';

const ctx = createTestContext();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

const DAY = 24 * 3600 * 1000;

function sessionCookie(res: request.Response): string {
  const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const cookie = cookies.find((c) => c.startsWith('sid='));
  if (!cookie) throw new Error('no session cookie');
  return cookie;
}

describe('POST /api/auth/register', () => {
  it('creates the user, default settings and an HttpOnly session cookie (web: no token in body)', async () => {
    const res = await request(ctx.app)
      .post('/api/auth/register')
      .send({ email: 'New.User@Example.com', password: STRONG_PASSWORD, timezone: 'Asia/Kolkata' });

    expect(res.status).toBe(201);
    expect(res.body.data.user).toMatchObject({ email: 'new.user@example.com', status: 'active' });
    expect(res.body.data.user.passwordHash).toBeUndefined();
    expect(res.body.data.session.token).toBeUndefined();
    expect(res.body.meta.requestId).toMatch(/^req_/);

    const cookie = sessionCookie(res);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);

    const settings = await request(ctx.app)
      .get('/api/settings')
      .set('Cookie', cookie.split(';')[0]!);
    expect(settings.body.data.settings.timezone).toBe('Asia/Kolkata');

    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'auth.registered'));
    expect(audit?.userId).toBe(res.body.data.user.id);
  });

  it('returns the token in the body for native clients and stores only its hash', async () => {
    const { token, userId } = await registerUser(ctx.app);
    const rows = await ctx.db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash.equals(hashSessionToken(token))).toBe(true);
    expect(rows[0]!.tokenHash.toString('utf8')).not.toContain(token);

    const [user] = await ctx.db.select().from(users).where(eq(users.id, userId));
    expect(user!.passwordHash).toMatch(/^\$argon2id\$/);
  });

  it('rejects duplicate emails case-insensitively with 409', async () => {
    await registerUser(ctx.app, { email: 'dup@example.com' });
    const res = await request(ctx.app)
      .post('/api/auth/register')
      .send({ email: 'DUP@example.com', password: STRONG_PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('rejects weak passwords and invalid input with field details', async () => {
    const weak = await request(ctx.app)
      .post('/api/auth/register')
      .send({ email: uniqueEmail(), password: 'short' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.details[0].path).toBe('body.password');

    const bad = await request(ctx.app)
      .post('/api/auth/register')
      .send({
        email: 'not-an-email',
        password: STRONG_PASSWORD,
        extra: true,
        timezone: 'Nowhere/City',
      });
    expect(bad.status).toBe(400);
    const paths = bad.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['body.email', 'body.timezone']));
  });

  it('is forbidden when registration is disabled', async () => {
    const closed = createTestContext((c) => {
      c.auth.registrationEnabled = false;
    });
    const res = await request(closed.app)
      .post('/api/auth/register')
      .send({ email: uniqueEmail(), password: STRONG_PASSWORD });
    await closed.close();
    expect(res.status).toBe(403);
  });
});

describe('POST /api/auth/login', () => {
  it('logs in with correct credentials (case-insensitive email)', async () => {
    const { email } = await registerUser(ctx.app);
    const res = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: email.toUpperCase(), password: STRONG_PASSWORD, client: 'native' });
    expect(res.status).toBe(200);
    expect(res.body.data.session.token).toHaveLength(43);
  });

  it('returns the same generic 401 for unknown email and wrong password, and audits both', async () => {
    const { email } = await registerUser(ctx.app);
    const wrong = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email, password: 'wrong password here' });
    const unknown = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'wrong password here' });

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error).toEqual(unknown.body.error);

    const failures = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'auth.login_failed'));
    expect(failures.map((f) => f.metadata.reason).sort()).toEqual([
      'bad_password',
      'unknown_email',
    ]);
  });
});

describe('sessions', () => {
  it('requires authentication', async () => {
    const res = await request(ctx.app).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('accepts bearer tokens and rejects malformed or unknown ones', async () => {
    const { token, userId } = await registerUser(ctx.app);
    const ok = await request(ctx.app).get('/api/auth/me').set(bearer(token));
    expect(ok.status).toBe(200);
    expect(ok.body.data.user.id).toBe(userId);

    expect(
      (await request(ctx.app).get('/api/auth/me').set('Authorization', 'Basic abc')).status,
    ).toBe(401);
    expect(
      (
        await request(ctx.app)
          .get('/api/auth/me')
          .set(bearer('x'.repeat(43)))
      ).status,
    ).toBe(401);
  });

  it('logout revokes the session', async () => {
    const { token } = await registerUser(ctx.app);
    expect((await request(ctx.app).post('/api/auth/logout').set(bearer(token))).status).toBe(204);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
  });

  it('expires after the absolute TTL even when active', async () => {
    const { token } = await registerUser(ctx.app);
    // Stay active every 5 days (well inside the idle TTL) up to day 29.
    for (const _ of [5, 10, 15, 20, 25]) {
      ctx.clock.advance(5 * DAY);
      expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(200);
    }
    ctx.clock.advance(4 * DAY); // day 29
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(200);
    ctx.clock.advance(2 * DAY); // day 31 > 30-day absolute TTL
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(401);
  });

  it('expires after the idle TTL, and activity extends it', async () => {
    const active = await registerUser(ctx.app);
    const idle = await registerUser(ctx.app);

    ctx.clock.advance(6 * DAY);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(active.token))).status).toBe(200);
    ctx.clock.advance(2 * DAY); // 8 days since login, 2 since last activity
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(active.token))).status).toBe(200);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(idle.token))).status).toBe(401);
  });

  it('changing the password revokes other sessions but keeps the current one', async () => {
    const { token, email } = await registerUser(ctx.app);
    const other = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email, password: STRONG_PASSWORD, client: 'native' });
    const otherToken = other.body.data.session.token as string;

    const bad = await request(ctx.app)
      .post('/api/auth/change-password')
      .set(bearer(token))
      .send({ currentPassword: 'not my password', newPassword: 'a brand new passphrase' });
    expect(bad.status).toBe(400);

    const res = await request(ctx.app)
      .post('/api/auth/change-password')
      .set(bearer(token))
      .send({ currentPassword: STRONG_PASSWORD, newPassword: 'a brand new passphrase' });
    expect(res.status).toBe(200);
    expect(res.body.data.revokedSessions).toBe(1);

    expect((await request(ctx.app).get('/api/auth/me').set(bearer(token))).status).toBe(200);
    expect((await request(ctx.app).get('/api/auth/me').set(bearer(otherToken))).status).toBe(401);
    const relogin = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email, password: 'a brand new passphrase' });
    expect(relogin.status).toBe(200);
  });
});
