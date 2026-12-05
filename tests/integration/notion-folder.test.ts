import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';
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

const TEMPLATE_COPY = '7a7a7a7a-1111-4222-8333-444455556666';
const workspace = { type: 'workspace', workspace: true };
const page = (id: string, title: string, parent: unknown = workspace) =>
  notion.pages.set(id, { id, title, parent, blocks: [], archived: false });

beforeEach(async () => {
  await ctx.reset();
  notion.pages.clear();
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

/** Full Connect flow: authorize URL → Notion → callback. */
async function connect() {
  const start = await request(ctx.app).get('/api/integrations/notion/connect').set(bearer(token));
  const state = new URL(start.body.data.authorizeUrl).searchParams.get('state')!;
  const res = await request(ctx.app)
    .get(`/api/integrations/notion/callback?state=${encodeURIComponent(state)}&code=c1`)
    .set(bearer(token));
  expect(res.body.data.status).toBe('connected');
  return res.body.data.integration;
}
const notionView = async () =>
  (await request(ctx.app).get('/api/integrations').set(bearer(token))).body.data.integrations.find(
    (i: { provider: string }) => i.provider === 'notion',
  );
const setFolder = (p: string) =>
  request(ctx.app).put('/api/notion/folder').set(bearer(token)).send({ page: p });

describe('Notion from the UI: the Jarvis folder', () => {
  it("uses the template page Notion copied while connecting as the user's folder", async () => {
    notion.state.tokenResponse.duplicated_template_id = TEMPLATE_COPY.replace(/-/g, '');
    page(TEMPLATE_COPY, 'Jarvis');
    const integration = await connect();
    expect(integration.settings).toEqual({ rootPage: { id: TEMPLATE_COPY, title: null } });

    const created = await ctx.services.notion.createPage(userId, { title: 'First note' });
    expect(notion.pages.get(created.id)!.parent).toEqual({
      type: 'page_id',
      page_id: TEMPLATE_COPY,
    });
  });

  it('uses no page at all until a folder is chosen', async () => {
    page('11111111-1111-4111-8111-111111111111', 'Diary');
    await connect();
    expect((await notionView()).settings).toEqual({});
    // Start each call only when it is awaited: a rejected promise left waiting in an array
    // is reported by Node as an unhandled rejection.
    for (const attempt of [
      () => ctx.services.notion.search(userId, '', 10),
      () => ctx.services.notion.createPage(userId, { title: 'x' }),
      () => ctx.services.notion.readPage(userId, '11111111-1111-4111-8111-111111111111', 100),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'NOTION_NO_WORKSPACE_PAGE' });
    }
    expect(notion.requests.filter((r) => r.path.startsWith('/search'))).toEqual([]);
  });

  it('lists shared pages (top-level first) and sets the chosen one as the folder', async () => {
    page('22222222-2222-4222-8222-222222222222', 'Projects');
    page('33333333-3333-4333-8333-333333333333', 'Sub page', {
      type: 'page_id',
      page_id: '22222222-2222-4222-8222-222222222222',
    });
    await connect();
    const list = await request(ctx.app).get('/api/notion/shared-pages').set(bearer(token));
    expect(list.status).toBe(200);
    expect(list.body.data.pages.map((p: { title: string; topLevel: boolean }) => p)).toEqual([
      expect.objectContaining({ title: 'Projects', topLevel: true }),
      expect.objectContaining({ title: 'Sub page', topLevel: false }),
    ]);

    // A pasted link works as well as an id.
    const res = await setFolder(
      'https://www.notion.so/Projects-22222222222242228222222222222222?pvs=4',
    );
    expect(res.status).toBe(200);
    expect(res.body.data.integration.settings).toEqual({
      rootPage: { id: '22222222-2222-4222-8222-222222222222', title: 'Projects' },
    });
    // Inside the folder: allowed. Outside: refused.
    await expect(
      ctx.services.notion.readPage(userId, '33333333-3333-4333-8333-333333333333', 100),
    ).resolves.toMatchObject({ title: 'Sub page' });
    page('44444444-4444-4444-8444-444444444444', 'Diary');
    await expect(
      ctx.services.notion.readPage(userId, '44444444-4444-4444-8444-444444444444', 100),
    ).rejects.toMatchObject({ code: 'NOTION_OUT_OF_SCOPE' });
  });

  it('rejects a folder Jarvis cannot open, and requires a connection', async () => {
    const notConnected = await setFolder('55555555-5555-4555-8555-555555555555');
    expect(notConnected.status).toBe(409);
    await connect();
    const missing = await setFolder('55555555-5555-4555-8555-555555555555');
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toContain('cannot open that page');
    const junk = await setFolder('not a page');
    expect(junk.status).toBe(400);
    expect((await notionView()).settings).toEqual({});
  });

  it('drops a default page left over from a previous folder', async () => {
    page('22222222-2222-4222-8222-222222222222', 'Projects');
    await connect();
    await request(ctx.app)
      .patch('/api/integrations/notion')
      .set(bearer(token))
      .send({ defaultParentPageId: '66666666-6666-4666-8666-666666666666' });
    await setFolder('22222222-2222-4222-8222-222222222222');
    expect((await notionView()).settings).toEqual({
      rootPage: { id: '22222222-2222-4222-8222-222222222222', title: 'Projects' },
    });
  });

  it('disconnects from the app: revokes the token at Notion and forgets it here', async () => {
    await connect();
    expect(await notionView()).toMatchObject({ status: 'connected', viaEnv: false });
    const res = await request(ctx.app).delete('/api/integrations/notion').set(bearer(token));
    expect(res.status).toBe(204);
    expect(notion.requests.some((r) => r.path === '/oauth/revoke')).toBe(true);
    expect(await notionView()).toMatchObject({ status: 'revoked', account: null });
    await expect(ctx.services.notion.search(userId, '', 5)).rejects.toMatchObject({
      code: 'INTEGRATION_NOT_CONNECTED',
    });
  });

  it('never lets the personal .env token replace a connection made in the app', async () => {
    await connect();
    const result = await ctx.services.integrations.connectFromEnv(userId, {
      notionToken: 'ntn_env_token',
      notionRootPage: 'https://www.notion.so/x-77777777777747778777777777777777',
      notionApiBaseUrl: NOTION_BASE,
    });
    expect(result).toEqual({ notion: 'unchanged' });
    expect(await ctx.services.integrations.accessToken(userId, 'notion')).toBe(
      'secret-notion-token',
    );
    expect((await notionView()).settings).toEqual({});
  });
});
