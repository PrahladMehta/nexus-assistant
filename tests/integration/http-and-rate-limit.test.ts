import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { RateLimiter } from '../../src/core/security/rate-limiter.js';
import { STRONG_PASSWORD, bearer, createTestContext, registerUser } from '../helpers/test-app.js';

const ctx = createTestContext();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

describe('HTTP conventions', () => {
  it('health reports the database status', async () => {
    const res = await request(ctx.app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.data.checks.database.status).toBe('ok');
  });

  it('returns a NOT_FOUND envelope for unknown routes', async () => {
    const res = await request(ctx.app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      error: { code: 'NOT_FOUND' },
      meta: { requestId: expect.any(String) },
    });
  });

  it('echoes a well-formed X-Request-Id and replaces a malformed one', async () => {
    const good = await request(ctx.app).get('/api/health').set('X-Request-Id', 'client-req-12345');
    expect(good.headers['x-request-id']).toBe('client-req-12345');
    expect(good.body.meta.requestId).toBe('client-req-12345');

    const bad = await request(ctx.app)
      .get('/api/health')
      .set('X-Request-Id', 'bad id with spaces <script>');
    expect(bad.headers['x-request-id']).toMatch(/^req_/);
  });

  it('rejects malformed JSON with 400 and oversized bodies with 413', async () => {
    const malformed = await request(ctx.app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": ');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.message).toBe('Malformed JSON body');

    const huge = await request(ctx.app)
      .post('/api/auth/login')
      .send({ email: 'a@b.com', password: 'x'.repeat(200_000) });
    expect(huge.status).toBe(413);
  });

  it('never leaks internals in error responses', async () => {
    const res = await request(ctx.app)
      .get('/api/auth/me')
      .set(bearer('x'.repeat(43)));
    expect(JSON.stringify(res.body)).not.toMatch(/stack|select|sessions/i);
  });

  it('sets security headers and hides x-powered-by', async () => {
    const res = await request(ctx.app).get('/api/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('allows configured CORS origins with credentials and blocks cross-origin writes', async () => {
    const allowed = await request(ctx.app)
      .get('/api/health')
      .set('Origin', 'http://localhost:5173');
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const evil = await request(ctx.app)
      .post('/api/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: 'a@b.com', password: STRONG_PASSWORD });
    expect(evil.status).toBe(403);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();

    const fromApp = await request(ctx.app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email: 'a@b.com', password: STRONG_PASSWORD });
    expect(fromApp.status).toBe(401); // passes the origin check, fails on credentials
  });
});

describe('rate limiting', () => {
  it('limits repeated logins for the same account with 429 + Retry-After, then resets', async () => {
    const { email } = await registerUser(ctx.app);
    const attempt = () =>
      request(ctx.app).post('/api/auth/login').send({ email, password: 'wrong password here' });

    for (let i = 0; i < 5; i += 1) expect((await attempt()).status).toBe(401);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    ctx.clock.advance(61_000);
    expect((await attempt()).status).toBe(401);
  });

  it('limits registrations per IP', async () => {
    const register = (n: number) =>
      request(ctx.app)
        .post('/api/auth/register')
        .send({ email: `rl${n}@example.com`, password: STRONG_PASSWORD });
    for (let i = 0; i < 5; i += 1) expect((await register(i)).status).toBe(201);
    expect((await register(99)).status).toBe(429);
  });

  it('exposes RateLimit headers on authenticated API calls', async () => {
    const { token } = await registerUser(ctx.app);
    const res = await request(ctx.app).get('/api/settings').set(bearer(token));
    expect(res.headers['ratelimit-limit']).toBe('300');
    expect(Number(res.headers['ratelimit-remaining'])).toBeLessThan(300);
  });

  it('counts atomically under concurrency', async () => {
    const limiter = new RateLimiter(ctx.db, ctx.clock);
    const results = await Promise.all(
      Array.from({ length: 25 }, () =>
        limiter.consume('concurrency-test', { limit: 10, windowSec: 60 }),
      ),
    );
    expect(results.map((r) => r.count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 1),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });
});
