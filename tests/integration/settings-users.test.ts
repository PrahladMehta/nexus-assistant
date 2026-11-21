import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs } from '../../src/db/schema/index.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';

const ctx = createTestContext();
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

describe('settings', () => {
  it('returns defaults for a new user', async () => {
    const { token } = await registerUser(ctx.app);
    const res = await request(ctx.app).get('/api/settings').set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.data.settings).toMatchObject({
      timezone: 'UTC',
      locale: 'en-IN',
      defaultCurrency: 'INR',
      digestEnabled: false,
      digestLocalTime: '08:00',
      digestChannels: ['in_app'],
    });
  });

  it('updates settings and audits the change with before/after values', async () => {
    const { token, userId } = await registerUser(ctx.app);
    const res = await request(ctx.app)
      .patch('/api/settings')
      .set(bearer(token))
      .send({
        timezone: 'America/New_York',
        defaultCurrency: 'USD',
        digestEnabled: true,
        digestLocalTime: '07:30',
      });
    expect(res.status).toBe(200);
    expect(res.body.data.settings).toMatchObject({
      timezone: 'America/New_York',
      defaultCurrency: 'USD',
      digestEnabled: true,
      digestLocalTime: '07:30',
    });

    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'settings.updated'));
    expect(audit?.userId).toBe(userId);
    expect(audit?.metadata).toMatchObject({
      changes: { timezone: { from: 'UTC', to: 'America/New_York' } },
    });
  });

  it('rejects invalid values and unknown keys', async () => {
    const { token } = await registerUser(ctx.app);
    const res = await request(ctx.app)
      .patch('/api/settings')
      .set(bearer(token))
      .send({ timezone: 'IST', role: 'admin' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it("only changes the caller's own settings", async () => {
    const a = await registerUser(ctx.app);
    const b = await registerUser(ctx.app);
    await request(ctx.app)
      .patch('/api/settings')
      .set(bearer(a.token))
      .send({ timezone: 'Asia/Tokyo' });
    const bSettings = await request(ctx.app).get('/api/settings').set(bearer(b.token));
    expect(bSettings.body.data.settings.timezone).toBe('UTC');
  });
});

describe('users/me', () => {
  it('updates the display name', async () => {
    const { token } = await registerUser(ctx.app);
    const res = await request(ctx.app)
      .patch('/api/users/me')
      .set(bearer(token))
      .send({ displayName: '  Jarvis Owner ' });
    expect(res.status).toBe(200);
    expect(res.body.data.user.displayName).toBe('Jarvis Owner');
    expect(
      (await request(ctx.app).get('/api/users/me').set(bearer(token))).body.data.user.displayName,
    ).toBe('Jarvis Owner');
  });

  it('cannot change email or status through the profile endpoint', async () => {
    const { token } = await registerUser(ctx.app);
    const res = await request(ctx.app)
      .patch('/api/users/me')
      .set(bearer(token))
      .send({ displayName: 'x', email: 'hijack@example.com', status: 'disabled' });
    expect(res.status).toBe(400);
  });
});
