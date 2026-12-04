import { randomUUID } from 'node:crypto';

export const NOTION_BASE = 'https://notion.test/v1';

interface FakePage {
  id: string;
  title: string;
  parent: unknown;
  blocks: Record<string, unknown>[];
  archived: boolean;
}

/**
 * In-memory stand-in for the Notion API + OAuth token endpoint, used through the
 * injected fetchFn. Records every request so tests can assert on what was sent.
 */
export function fakeNotion() {
  const pages = new Map<string, FakePage>();
  /** Databases (only their place in the tree matters here). */
  const databases = new Map<string, { id: string; parent: unknown }>();
  const requests: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  const state = {
    tokenResponse: {
      access_token: 'secret-notion-token',
      token_type: 'bearer',
      bot_id: 'bot-1',
      workspace_id: 'ws-1',
      workspace_name: 'My Workspace',
    } as Record<string, unknown>,
    tokenStatus: 200,
    /** Responds with this status to the next N non-OAuth API calls. */
    failNext: [] as number[],
    validTokens: new Set(['secret-notion-token', 'refreshed-token']),
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const pageJson = (p: FakePage) => ({
    object: 'page',
    id: p.id,
    url: `https://www.notion.so/${p.id.replace(/-/g, '')}`,
    archived: p.archived,
    parent: p.parent ?? { type: 'workspace', workspace: true },
    last_edited_time: '2026-02-10T00:00:00.000Z',
    properties: { title: { id: 'title', type: 'title', title: [{ plain_text: p.title }] } },
  });

  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.origin + '/v1' !== NOTION_BASE) throw new TypeError(`unexpected host ${url.origin}`);
    const path = url.pathname.replace(/^\/v1/, '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const auth = (init.headers as Record<string, string>)?.authorization ?? null;
    requests.push({ method, path: path + url.search, body, auth });

    if (path === '/oauth/token') {
      if (!auth?.startsWith('Basic ')) return json(401, { error: 'invalid_client' });
      return json(
        state.tokenStatus,
        state.tokenStatus === 200 ? state.tokenResponse : { error: 'invalid_grant' },
      );
    }
    if (path === '/oauth/revoke') return json(200, {});

    if (!auth || !state.validTokens.has(auth.replace('Bearer ', '')))
      return json(401, { message: 'API token is invalid.' });
    const fail = state.failNext.shift();
    if (fail) return json(fail, { message: `simulated ${fail}` });

    if (path === '/search' && method === 'POST') {
      const q = String(body.query ?? '').toLowerCase();
      const results = [...pages.values()]
        .filter((p) => !p.archived && p.title.toLowerCase().includes(q))
        .map(pageJson);
      return json(200, { results, has_more: false });
    }
    if (path === '/pages' && method === 'POST') {
      const page: FakePage = {
        id: randomUUID(),
        title: body.properties.title.title
          .map((t: { text: { content: string } }) => t.text.content)
          .join(''),
        parent: body.parent,
        blocks: body.children ?? [],
        archived: false,
      };
      pages.set(page.id, page);
      return json(200, pageJson(page));
    }
    let m = /^\/databases\/([0-9a-f-]{36})$/.exec(path);
    if (m) {
      const db = databases.get(m[1]!);
      return db
        ? json(200, { object: 'database', id: db.id, parent: db.parent })
        : json(404, { message: 'Could not find database' });
    }
    m = /^\/pages\/([0-9a-f-]{36})$/.exec(path);
    // Real Notion answers 400 (not 404) for a database id on the pages endpoint.
    if (m && databases.has(m[1]!))
      return json(400, {
        code: 'validation_error',
        message: `Provided ID ${m[1]} is a database, not a page. Use the retrieve database API instead.`,
      });
    if (m) {
      const page = pages.get(m[1]!);
      if (!page) return json(404, { message: 'Could not find page' });
      if (method === 'PATCH') {
        if (body.properties?.title)
          page.title = body.properties.title.title
            .map((t: { text: { content: string } }) => t.text.content)
            .join('');
        if (typeof body.archived === 'boolean') page.archived = body.archived;
      }
      return json(200, pageJson(page));
    }
    m = /^\/blocks\/([0-9a-f-]{36})\/children$/.exec(path);
    if (m) {
      const page = pages.get(m[1]!);
      if (!page) return json(404, { message: 'Could not find block' });
      if (method === 'PATCH') {
        if (body.children.length > 100)
          return json(400, { message: 'children length should be ≤ 100' });
        page.blocks.push(...body.children);
        return json(200, { results: body.children });
      }
      // Notion returns plain_text on read.
      const results = page.blocks.map((b) => {
        const type = String(b.type);
        const inner = { ...(b[type] as Record<string, unknown>) };
        if (Array.isArray(inner.rich_text)) {
          inner.rich_text = (inner.rich_text as { text: { content: string } }[]).map((t) => ({
            ...t,
            plain_text: t.text.content,
          }));
        }
        return { ...b, [type]: inner };
      });
      return json(200, { results, has_more: false, next_cursor: null });
    }
    return json(404, { message: `no route ${method} ${path}` });
  }) as typeof fetch;

  return { fetchFn, pages, databases, requests, state };
}
