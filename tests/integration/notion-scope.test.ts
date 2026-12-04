import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { integrations } from '../../src/db/schema/index.js';
import { ToolError } from '../../src/modules/agent/tools/types.js';
import { createTestContext, registerUser } from '../helpers/test-app.js';
import { NOTION_BASE, fakeNotion } from '../helpers/fake-notion.js';

const notion = fakeNotion();
const ctx = createTestContext(
  (config) => {
    config.integrations = {
      ...config.integrations,
      notion: { clientId: 'c', clientSecret: 's', apiBaseUrl: NOTION_BASE },
    };
  },
  { fetchFn: notion.fetchFn },
);
const svc = () => ctx.services.notion;
let userId: string;

const page = (title: string, parent: unknown = { type: 'workspace', workspace: true }) => {
  const id = crypto.randomUUID();
  notion.pages.set(id, { id, title, parent, blocks: [], archived: false });
  return id;
};
const under = (id: string) => ({ type: 'page_id', page_id: id });

let root: string;
let inside: string;
let nested: string;
let outside: string;

beforeEach(async () => {
  await ctx.reset();
  notion.pages.clear();
  notion.requests.length = 0;
  ({ userId } = await registerUser(ctx.app));
  await ctx.services.integrations.connectWithTokens(userId, 'notion', {
    accessToken: 'secret-notion-token',
    externalAccountLabel: 'My Workspace',
  });
  root = page('Jarvis');
  inside = page('Notes', under(root));
  nested = page('Physics', under(inside));
  outside = page('Private diary');
  await ctx.db
    .update(integrations)
    .set({ metadata: { rootPageId: root } })
    .where(eq(integrations.userId, userId));
});
afterAll(() => ctx.close());

const outOfScope = (p: Promise<unknown>) =>
  expect(p).rejects.toSatisfy((e) => e instanceof ToolError && e.code === 'NOTION_OUT_OF_SCOPE');

describe('Notion root page scope', () => {
  it('reads and writes pages inside the root page, at any depth', async () => {
    await expect(svc().readPage(userId, nested, 1000)).resolves.toMatchObject({ id: nested });
    await expect(
      svc().appendContent(userId, { pageId: nested, content: 'hello' }),
    ).resolves.toMatchObject({ blocksAdded: 1 });
    const created = await svc().createPage(userId, { title: 'New' });
    expect(notion.pages.get(created.id)?.parent).toEqual(under(root));
  });

  it('refuses to read or write anything outside the root page', async () => {
    await outOfScope(svc().readPage(userId, outside, 1000));
    await outOfScope(svc().appendContent(userId, { pageId: outside, content: 'x' }));
    await outOfScope(svc().updatePage(userId, { pageId: outside, title: 'x' }));
    await outOfScope(svc().createPage(userId, { title: 'x', parentPageId: outside }));
    await outOfScope(svc().movePage(userId, { pageId: inside, toParentPageId: outside }));
    await outOfScope(svc().movePage(userId, { pageId: outside, toParentPageId: root }));
    expect(notion.pages.get(outside)).toMatchObject({ title: 'Private diary', blocks: [] });
  });

  it('hides outside pages from search', async () => {
    const titles = (await svc().search(userId, '', 10)).map((p) => p.title).sort();
    expect(titles).toEqual(['Jarvis', 'Notes', 'Physics']);
  });

  it('handles pages that live in a database (inside and outside the folder)', async () => {
    // Jarvis → Tasks (database) → "Dance"; Elsewhere (database) → "Secret".
    const tasks = crypto.randomUUID();
    const elsewhere = crypto.randomUUID();
    notion.databases.set(tasks, { id: tasks, parent: under(root) });
    notion.databases.set(elsewhere, {
      id: elsewhere,
      parent: { type: 'workspace', workspace: true },
    });
    const dance = page('Dance', { type: 'database_id', database_id: tasks });
    page('Secret', { type: 'database_id', database_id: elsewhere });

    const titles = (await svc().search(userId, '', 20)).map((p) => p.title).sort();
    expect(titles).toEqual(['Dance', 'Jarvis', 'Notes', 'Physics']);
    await expect(svc().readPage(userId, dance, 100)).resolves.toMatchObject({ title: 'Dance' });
    // Databases were looked up as databases, never as pages.
    expect(notion.requests.some((r) => r.path === `/pages/${tasks}`)).toBe(false);
  });

  it('does not let the root page itself be deleted', async () => {
    await expect(svc().updatePage(userId, { pageId: root, archived: true })).rejects.toSatisfy(
      (e) => e instanceof ToolError && e.code === 'NOTION_ROOT_LOCKED',
    );
  });
});
