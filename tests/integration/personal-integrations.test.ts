import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestContext, registerUser } from '../helpers/test-app.js';
import { startPersonalSetup } from '../../src/modules/integrations/personal-setup.js';
import { createLogger } from '../../src/core/logging/logger.js';

const NOTION_BASE = 'https://notion.test/v1';
const idToken = `x.${Buffer.from(JSON.stringify({ sub: 'g-1', email: 'me@gmail.com' })).toString('base64url')}.y`;
const calls: string[] = [];

const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  calls.push(url);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url === `${NOTION_BASE}/users/me`) {
    const auth = new Headers(init?.headers).get('authorization');
    return auth === 'Bearer ntn_good'
      ? json(200, { id: 'bot-1', name: 'Jarvis', bot: { workspace_name: 'My Workspace' } })
      : json(401, { code: 'unauthorized' });
  }
  if (url === 'https://oauth2.googleapis.com/token') {
    const body = new URLSearchParams(String(init?.body));
    return body.get('refresh_token') === 'rt_good'
      ? json(200, {
          access_token: 'ya29.access',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/calendar.events',
          id_token: idToken,
        })
      : json(400, { error: 'invalid_grant' });
  }
  return json(404, {});
}) as typeof fetch;

const ctx = createTestContext(
  (config) => {
    config.integrations = {
      ...config.integrations,
      notion: null,
      google: { clientId: 'g-client', clientSecret: 'g-secret' },
    };
  },
  { fetchFn },
);
const svc = ctx.services.integrations;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  calls.length = 0;
  ({ userId } = await registerUser(ctx.app));
});
afterAll(() => ctx.close());

const src = (notionToken?: string, googleRefreshToken?: string) => ({
  notionToken,
  googleRefreshToken,
  notionApiBaseUrl: NOTION_BASE,
});

describe('personal setup: integrations from env', () => {
  it('connects Notion and Google from env tokens, visible to tools', async () => {
    expect(await svc.connectFromEnv(userId, src('ntn_good', 'rt_good'))).toEqual({
      notion: 'connected',
      google: 'connected',
    });
    expect(await svc.connected(userId)).toEqual(new Set(['notion', 'google']));
    expect(await svc.accessToken(userId, 'notion')).toBe('ntn_good');
    expect(await svc.accessToken(userId, 'google')).toBe('ya29.access');

    const views = await svc.list(userId);
    expect(views.find((v) => v.provider === 'notion')).toMatchObject({
      status: 'connected',
      account: 'My Workspace',
      available: false, // no OAuth client: env-only
      viaEnv: true, // the app hides Disconnect: it would come back on restart
    });
    expect(views.find((v) => v.provider === 'google')).toMatchObject({
      status: 'connected',
      account: 'me@gmail.com',
    });
  });

  it('is idempotent: unchanged tokens make no provider calls', async () => {
    await svc.connectFromEnv(userId, src('ntn_good', 'rt_good'));
    calls.length = 0;
    expect(await svc.connectFromEnv(userId, src('ntn_good', 'rt_good'))).toEqual({
      notion: 'unchanged',
      google: 'unchanged',
    });
    expect(calls).toEqual([]);
  });

  it('does not connect rejected tokens', async () => {
    expect(await svc.connectFromEnv(userId, src('ntn_bad', 'rt_bad'))).toEqual({
      notion: 'failed',
      google: 'failed',
    });
    expect((await svc.connected(userId)).size).toBe(0);
  });

  it('confines Notion to NOTION_ROOT_PAGE, and lifts it when unset', async () => {
    const root = 'https://www.notion.so/Jarvis-0123456789abcdef0123456789abcdef';
    await svc.connectFromEnv(userId, { ...src('ntn_good'), notionRootPage: root });
    expect((await svc.metadata(userId, 'notion')).rootPageId).toBe(
      '01234567-89ab-cdef-0123-456789abcdef',
    );

    await svc.connectFromEnv(userId, src('ntn_good'));
    expect((await svc.metadata(userId, 'notion')).rootPageId).toBeUndefined();
  });

  it('ignores a NOTION_ROOT_PAGE that is not a page id', async () => {
    await svc.connectFromEnv(userId, { ...src('ntn_good'), notionRootPage: 'not-a-page' });
    expect((await svc.metadata(userId, 'notion')).rootPageId).toBeUndefined();
  });

  it('attaches to OWNER_EMAIL at startup', async () => {
    const config = structuredClone(ctx.config);
    const email = (await ctx.db.query.users.findFirst())!.email;
    config.integrations.personal = {
      ownerEmail: email,
      notionApiBaseUrl: NOTION_BASE,
      notionToken: 'ntn_good',
    };
    const stop = startPersonalSetup({
      config,
      db: ctx.db,
      integrations: svc,
      logger: createLogger({ level: 'silent' }),
    });
    await vi.waitFor(async () => expect(await svc.connected(userId)).toEqual(new Set(['notion'])));
    stop();
  });
});
