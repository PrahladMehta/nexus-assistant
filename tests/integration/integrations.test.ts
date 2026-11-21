import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, integrations, oauthStates } from '../../src/db/schema/index.js';
import { STRONG_PASSWORD, bearer, createTestContext, registerUser } from '../helpers/test-app.js';
import { NOTION_BASE, fakeNotion } from '../helpers/fake-notion.js';

const notion = fakeNotion();
const ctx = createTestContext(
  (config) => {
    config.integrations = {
      ...config.integrations,
      notion: { clientId: 'notion-client', clientSecret: 'notion-secret', apiBaseUrl: NOTION_BASE },
    };
  },
  { fetchFn: notion.fetchFn },
);
let token: string;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  notion.requests.length = 0;
  notion.state.tokenStatus = 200;
  notion.state.tokenResponse = {
    access_token: 'secret-notion-token',
    bot_id: 'bot-1',
    workspace_id: 'ws-1',
    workspace_name: 'My Workspace',
  };
  ({ token, userId } = await registerUser(ctx.app));
});
afterAll(() => ctx.close());

async function startConnect(t = token, query = '') {
  const res = await request(ctx.app).get(`/api/integrations/notion/connect${query}`).set(bearer(t));
  expect(res.status).toBe(200);
  const url = new URL(res.body.data.authorizeUrl);
  return { url, state: url.searchParams.get('state')! };
}

const callback = (state: string, extra = '', t = token) =>
  request(ctx.app)
    .get(`/api/integrations/notion/callback?state=${encodeURIComponent(state)}${extra}`)
    .set(bearer(t));

describe('integrations: OAuth', () => {
  it('lists providers with availability and status', async () => {
    const res = await request(ctx.app).get('/api/integrations').set(bearer(token));
    expect(res.body.data.integrations).toEqual([
      expect.objectContaining({ provider: 'notion', available: true, status: 'not_connected' }),
      expect.objectContaining({ provider: 'google', available: false, status: 'not_connected' }),
    ]);
  });

  it('builds the authorize URL with a one-time state stored only as a hash', async () => {
    const { url, state } = await startConnect();
    expect(url.origin + url.pathname).toBe(`${NOTION_BASE}/oauth/authorize`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'notion-client',
      response_type: 'code',
      owner: 'user',
      redirect_uri: 'http://localhost:3000/api/integrations/notion/callback',
    });
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await ctx.db.select().from(oauthStates);
    expect(row!.stateHash.toString('base64url')).not.toBe(state);
  });

  it('connects: exchanges the code, encrypts tokens and never exposes them', async () => {
    const { state } = await startConnect();
    const res = await callback(state, '&code=auth-code-1');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'connected',
      integration: { status: 'connected', account: 'My Workspace' },
    });
    expect(JSON.stringify(res.body)).not.toContain('secret-notion-token');

    const tokenCall = notion.requests.find((r) => r.path === '/oauth/token')!;
    expect(tokenCall.auth).toBe(
      `Basic ${Buffer.from('notion-client:notion-secret').toString('base64')}`,
    );
    expect(tokenCall.body).toMatchObject({ grant_type: 'authorization_code', code: 'auth-code-1' });

    const [row] = await ctx.db.select().from(integrations).where(eq(integrations.userId, userId));
    expect(row!.accessTokenEnc!.toString('utf8')).not.toContain('secret-notion-token');
    expect(await ctx.services.integrations.accessToken(userId, 'notion')).toBe(
      'secret-notion-token',
    );
    expect(await ctx.services.integrations.connected(userId)).toEqual(new Set(['notion']));

    const actions = (await ctx.db.select().from(auditLogs)).map((a) => a.action);
    expect(actions).toContain('integration.connected');
  });

  it('rejects replayed, unknown and expired states', async () => {
    const { state } = await startConnect();
    expect((await callback(state, '&code=c')).status).toBe(200);
    expect((await callback(state, '&code=c')).status).toBe(400); // replay
    expect((await callback('made-up-state', '&code=c')).status).toBe(400);

    const second = await startConnect();
    ctx.clock.advance(11 * 60_000);
    expect((await callback(second.state, '&code=c')).status).toBe(400);
  });

  it('refuses a state issued to another account (login-CSRF / account mix-up)', async () => {
    const attacker = await registerUser(ctx.app);
    const { state } = await startConnect(attacker.token);
    const res = await callback(state, '&code=attacker-code', token);
    expect(res.status).toBe(403);
    expect(await ctx.services.integrations.connected(userId)).toEqual(new Set());
  });

  it('handles the user denying access', async () => {
    const { state } = await startConnect(token, '?returnTo=http://localhost:5173/settings');
    const res = await callback(state, '&error=access_denied');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      'http://localhost:5173/settings?integration=notion&status=denied',
    );
  });

  it('redirects back only to allowed origins', async () => {
    const ok = await startConnect(token, '?returnTo=http://localhost:5173/settings/integrations');
    const res = await callback(ok.state, '&code=c');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      'http://localhost:5173/settings/integrations?integration=notion&status=connected',
    );

    const evil = await request(ctx.app)
      .get('/api/integrations/notion/connect?returnTo=https://evil.example/steal')
      .set(bearer(token));
    expect(evil.status).toBe(400);
  });

  it('supports a direct browser redirect to the provider', async () => {
    const res = await request(ctx.app)
      .get('/api/integrations/notion/connect?redirect=1')
      .set(bearer(token));
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^https:\/\/notion\.test\/v1\/oauth\/authorize\?/);
  });

  it('reports a rejected code exchange without storing anything', async () => {
    notion.state.tokenStatus = 400;
    const { state } = await startConnect();
    const res = await callback(state, '&code=bad');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INTEGRATION_NOT_CONNECTED');
    expect(await ctx.db.select().from(integrations)).toHaveLength(0);
  });

  it('refreshes expiring tokens once, under a lock', async () => {
    notion.state.tokenResponse = {
      ...notion.state.tokenResponse,
      refresh_token: 'refresh-1',
      expires_in: 3600,
    };
    const { state } = await startConnect();
    await callback(state, '&code=c');

    notion.state.tokenResponse = {
      access_token: 'refreshed-token',
      refresh_token: 'refresh-2',
      expires_in: 3600,
    };
    ctx.clock.advance(3590 * 1000); // within the 60 s refresh window
    const tokens = await Promise.all([
      ctx.services.integrations.accessToken(userId, 'notion'),
      ctx.services.integrations.accessToken(userId, 'notion'),
    ]);
    expect(tokens).toEqual(['refreshed-token', 'refreshed-token']);
    const refreshes = notion.requests.filter(
      (r) =>
        r.path === '/oauth/token' &&
        (r.body as { grant_type: string }).grant_type === 'refresh_token',
    );
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.body).toMatchObject({ refresh_token: 'refresh-1' });
  });

  it('marks the connection broken when refresh is rejected', async () => {
    notion.state.tokenResponse = {
      ...notion.state.tokenResponse,
      refresh_token: 'refresh-1',
      expires_in: 60,
    };
    const { state } = await startConnect();
    await callback(state, '&code=c');
    notion.state.tokenStatus = 400;
    ctx.clock.advance(120_000);
    await expect(ctx.services.integrations.accessToken(userId, 'notion')).rejects.toMatchObject({
      code: 'INTEGRATION_NOT_CONNECTED',
    });
    const list = (await request(ctx.app).get('/api/integrations').set(bearer(token))).body.data
      .integrations;
    expect(list[0]).toMatchObject({
      status: 'error',
      lastError: 'Refresh rejected; reconnect required',
    });
  });

  it('disconnect revokes and wipes tokens; settings persist across reconnects', async () => {
    const { state } = await startConnect();
    await callback(state, '&code=c');
    const parent = '1a2b3c4d-5e6f-4708-9a0b-1c2d3e4f5061';
    const patched = await request(ctx.app)
      .patch('/api/integrations/notion')
      .set(bearer(token))
      .send({ defaultParentPageId: parent });
    expect(patched.body.data.integration.settings).toEqual({ defaultParentPageId: parent });

    const again = await startConnect();
    await callback(again.state, '&code=c2');
    expect((await ctx.services.integrations.metadata(userId, 'notion')).defaultParentPageId).toBe(
      parent,
    );

    expect(
      (await request(ctx.app).delete('/api/integrations/notion').set(bearer(token))).status,
    ).toBe(204);
    expect(notion.requests.some((r) => r.path === '/oauth/revoke')).toBe(true);
    const [row] = await ctx.db.select().from(integrations).where(eq(integrations.userId, userId));
    expect(row).toMatchObject({ status: 'revoked', accessTokenEnc: null, refreshTokenEnc: null });
    await expect(ctx.services.integrations.accessToken(userId, 'notion')).rejects.toMatchObject({
      code: 'INTEGRATION_NOT_CONNECTED',
    });
    expect(
      (await request(ctx.app).delete('/api/integrations/notion').set(bearer(token))).status,
    ).toBe(404);
  });

  it('requires a session for every integrations endpoint and validates the provider', async () => {
    expect((await request(ctx.app).get('/api/integrations')).status).toBe(401);
    expect(
      (await request(ctx.app).get('/api/integrations/notion/callback?state=x&code=y')).status,
    ).toBe(401);
    expect(
      (await request(ctx.app).get('/api/integrations/slack/connect').set(bearer(token))).status,
    ).toBe(400);
    expect(
      (await request(ctx.app).get('/api/integrations/google/connect').set(bearer(token))).status,
    ).toBe(503);
    expect(STRONG_PASSWORD).toBeTruthy();
  });
});
