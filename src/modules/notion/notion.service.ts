import type { Logger } from '../../core/logging/logger.js';
import { ToolError } from '../agent/tools/types.js';
import type { IntegrationsService } from '../integrations/integrations.service.js';
import {
  blocksToText,
  chunkBlocks,
  markdownToBlocks,
  normalizePageId,
  richText,
  type NotionBlock,
} from './notion-blocks.js';

export const NOTION_VERSION = '2022-06-28';
const TIMEOUT_MS = 15_000;
const READ_BLOCK_LIMIT = 300;
/** How far up the parent chain to look before giving up (deep nesting is rare). */
const MAX_ANCESTRY_DEPTH = 30;
/** Ancestry answers are cached briefly: pages rarely move, and every tool call checks. */
const SCOPE_CACHE_MS = 5 * 60_000;

export interface NotionPageRef {
  id: string;
  title: string;
  url: string;
  lastEditedAt: string | null;
}

type Json = Record<string, unknown>;

export interface NotionChild {
  id: string;
  title: string;
  type: 'page' | 'database';
}

function titleOf(page: Json): string {
  const props = (page.properties ?? {}) as Record<
    string,
    { type?: string; title?: { plain_text?: string }[] }
  >;
  const titleProp = Object.values(props).find((p) => p.type === 'title');
  return titleProp?.title?.map((t) => t.plain_text ?? '').join('') || 'Untitled';
}

function titlePropName(page: Json): string {
  const props = (page.properties ?? {}) as Record<string, { type?: string }>;
  return Object.entries(props).find(([, p]) => p.type === 'title')?.[0] ?? 'title';
}

/** The id a Notion `parent` object points at, or null for the workspace (the top). */
function parentId(parent: Json | undefined): string | null {
  if (!parent) return null;
  for (const key of ['page_id', 'block_id', 'database_id', 'data_source_id']) {
    if (typeof parent[key] === 'string') return normalizePageId(parent[key] as string);
  }
  return null;
}

type ObjectKind = 'pages' | 'blocks' | 'databases';

/** Which endpoint the id in a Notion `parent` object belongs to. */
function parentKind(parent: Json | undefined): ObjectKind | undefined {
  if (!parent) return undefined;
  if (typeof parent.page_id === 'string') return 'pages';
  if (typeof parent.block_id === 'string') return 'blocks';
  if (typeof parent.database_id === 'string') return 'databases';
  return undefined;
}

const toRef = (page: Json): NotionPageRef => ({
  id: String(page.id),
  title: titleOf(page),
  url: String(page.url ?? ''),
  lastEditedAt: typeof page.last_edited_time === 'string' ? page.last_edited_time : null,
});

/**
 * Notion API access on behalf of a user. Tokens come from the integration vault and
 * never leave this class. Errors are mapped to ToolErrors the agent can reason about.
 */
export class NotionService {
  constructor(
    private readonly integrations: IntegrationsService,
    private readonly logger: Logger,
    private readonly opts: { baseUrl: string; fetchFn?: typeof fetch },
  ) {}

  private async call(
    userId: string,
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Json> {
    const token = await this.integrations.accessToken(userId, 'notion');
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await (this.opts.fetchFn ?? fetch)(`${this.opts.baseUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'notion-version': NOTION_VERSION,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      // A write that never got a response may or may not have happened.
      const kind = method === 'GET' ? 'retryable' : 'unknown_outcome';
      throw new ToolError(
        kind,
        timeout.aborted ? 'NOTION_TIMEOUT' : 'NOTION_UNREACHABLE',
        `Notion did not respond: ${(err as Error).message}`,
      );
    }
    const json = (await res.json().catch(() => ({}))) as Json;
    if (res.ok) return json;

    const message =
      typeof json.message === 'string' ? json.message.slice(0, 300) : `HTTP ${res.status}`;
    if (res.status === 401) {
      await this.integrations.markAuthFailed(userId, 'notion', 'Notion rejected the access token');
      throw new ToolError(
        'non_retryable',
        'INTEGRATION_NOT_CONNECTED',
        'Notion access was revoked — please reconnect Notion.',
      );
    }
    if (res.status === 403 || res.status === 404) {
      throw new ToolError(
        'non_retryable',
        'NOTION_NOT_FOUND',
        `Notion: ${message}. The page may not exist or is not shared with Jarvis.`,
      );
    }
    if (res.status === 429 || res.status === 409 || res.status >= 500) {
      throw new ToolError(
        'retryable',
        'NOTION_UNAVAILABLE',
        `Notion is busy (${res.status}): ${message}`,
      );
    }
    throw new ToolError(
      'non_retryable',
      'NOTION_INVALID_REQUEST',
      `Notion rejected the request: ${message}`,
    );
  }

  // ── workspace scope ────────────────────────────────────────────
  // Every page Jarvis reads or changes must be the user's Jarvis folder (metadata.rootPageId)
  // or inside it — other pages shared with the integration stay off-limits. With no folder
  // set, Jarvis uses nothing at all (fail closed) and asks the user to choose one.
  private readonly scopeCache = new Map<string, { inside: boolean; at: number }>();

  private async rootPageId(userId: string): Promise<string | null> {
    const metadata = await this.integrations.metadata(userId, 'notion');
    const root = typeof metadata.rootPageId === 'string' ? metadata.rootPageId : null;
    return root ? normalizePageId(root) : null;
  }

  /** Throws unless `pageId` is the Jarvis folder or inside it. Returns the folder id. */
  private async assertInScope(userId: string, pageId: string, signal?: AbortSignal) {
    const root = await this.requireRoot(userId);
    if (await this.isInside(userId, root, pageId, undefined, signal)) return root;
    throw new ToolError(
      'non_retryable',
      'NOTION_OUT_OF_SCOPE',
      'That page is outside the Notion folder you gave Jarvis access to, so Jarvis may not ' +
        'use it. Move it into that folder in Notion first.',
    );
  }

  /** Walks up the parent chain (page → block → database → …) looking for `root`. */
  private async isInside(
    userId: string,
    root: string,
    id: string,
    knownParent?: Json,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const visited: string[] = [];
    let current: string | null = id;
    let parent: Json | undefined = knownParent;
    /** What `current` is, when known from its child's parent object (page/block/database). */
    let kind: ObjectKind | undefined;
    let verdict = false;
    for (let depth = 0; current && depth < MAX_ANCESTRY_DEPTH; depth += 1) {
      if (current === root) {
        verdict = true;
        break;
      }
      const cached = this.scopeCache.get(`${userId}:${root}:${current}`);
      if (cached && Date.now() - cached.at < SCOPE_CACHE_MS) {
        verdict = cached.inside;
        break;
      }
      visited.push(current);
      if (!parent) parent = await this.parentOf(userId, current, kind, signal);
      current = parentId(parent);
      kind = parentKind(parent);
      parent = undefined;
    }
    const at = Date.now();
    for (const v of visited) this.scopeCache.set(`${userId}:${root}:${v}`, { inside: verdict, at });
    return verdict;
  }

  /**
   * The parent object of a page, block or database. `kind` comes from the child's parent
   * object; without it each endpoint is tried (Notion rejects a database id on /pages with
   * a 400, not a 404, so both count as "not this kind").
   */
  private async parentOf(
    userId: string,
    id: string,
    kind: ObjectKind | undefined,
    signal?: AbortSignal,
  ): Promise<Json> {
    const kinds: ObjectKind[] = kind ? [kind] : ['pages', 'blocks', 'databases'];
    for (const k of kinds) {
      try {
        const obj = await this.call(userId, 'GET', `/${k}/${id}`, undefined, signal);
        return (obj.parent ?? {}) as Json;
      } catch (err) {
        const wrongKind =
          err instanceof ToolError &&
          (err.code === 'NOTION_NOT_FOUND' || err.code === 'NOTION_INVALID_REQUEST');
        if (!wrongKind) throw err;
      }
    }
    return { type: 'workspace', workspace: true };
  }

  private forgetScope(userId: string) {
    for (const key of this.scopeCache.keys())
      if (key.startsWith(`${userId}:`)) this.scopeCache.delete(key);
  }

  /** The Jarvis folder, or a clear error asking the user to choose one. */
  private async requireRoot(userId: string): Promise<string> {
    const root = await this.rootPageId(userId);
    if (root) return root;
    throw new ToolError(
      'non_retryable',
      'NOTION_NO_WORKSPACE_PAGE',
      'No Notion folder has been shared with Jarvis yet, so it may not use any page. Open ' +
        'Connections → Notion → Folder and choose the page Jarvis may use.',
    );
  }

  /** Where new pages go when none is given: the default page if set, else the folder. */
  private async defaultParent(userId: string): Promise<string> {
    const root = await this.requireRoot(userId);
    const fallback = (await this.integrations.metadata(userId, 'notion')).defaultParentPageId;
    return (typeof fallback === 'string' && normalizePageId(fallback)) || root;
  }

  // ── choosing the folder (settings, not agent tools) ────────────
  /**
   * Pages shared with this connection, for picking a Jarvis folder. Not scoped — this is
   * how the user decides the scope. Top-level pages come first.
   */
  async sharedPages(
    userId: string,
    signal?: AbortSignal,
  ): Promise<(NotionPageRef & { topLevel: boolean })[]> {
    const res = await this.call(
      userId,
      'POST',
      '/search',
      {
        filter: { property: 'object', value: 'page' },
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: 100,
      },
      signal,
    );
    return ((res.results ?? []) as Json[])
      .filter((p) => !p.archived && !p.in_trash)
      .map((p) => ({ ...toRef(p), topLevel: parentId(p.parent as Json) === null }))
      .sort((a, b) => Number(b.topLevel) - Number(a.topLevel));
  }

  /** Checks that `pageInput` is a page this connection can open; returns it for display. */
  async describeFolder(userId: string, pageInput: string, signal?: AbortSignal) {
    const id = this.pageId(pageInput);
    let page: Json;
    try {
      page = await this.call(userId, 'GET', `/pages/${id}`, undefined, signal);
    } catch (err) {
      if (err instanceof ToolError && err.code === 'NOTION_NOT_FOUND') {
        throw new ToolError(
          'non_retryable',
          'NOTION_FOLDER_UNAVAILABLE',
          'Jarvis cannot open that page. Make sure it is a page (not a database) and that it ' +
            'was shared with Jarvis when you connected Notion (or reconnect and select it).',
        );
      }
      throw err;
    }
    if (page.archived || page.in_trash) {
      throw new ToolError(
        'non_retryable',
        'NOTION_FOLDER_UNAVAILABLE',
        'That page is in the trash.',
      );
    }
    this.forgetScope(userId);
    return toRef(page);
  }

  // ── folders ────────────────────────────────────────────────────
  /** Child pages and databases of a page ("the contents of a folder"). */
  async listChildren(
    userId: string,
    pageInput: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ parent: NotionPageRef; children: NotionChild[] }> {
    const id = pageInput ? this.pageId(pageInput) : await this.requireRoot(userId);
    await this.assertInScope(userId, id, signal);
    const parent = toRef(await this.call(userId, 'GET', `/pages/${id}`, undefined, signal));
    return { parent, children: await this.childPages(userId, id, signal) };
  }

  private async childPages(userId: string, id: string, signal?: AbortSignal) {
    const children: NotionChild[] = [];
    let cursor: string | undefined;
    do {
      const qs = new URLSearchParams({
        page_size: '100',
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      const res = await this.call(userId, 'GET', `/blocks/${id}/children?${qs}`, undefined, signal);
      for (const b of (res.results ?? []) as Json[]) {
        if (b.type === 'child_page')
          children.push({
            id: String(b.id),
            title: String((b.child_page as Json)?.title ?? ''),
            type: 'page',
          });
        if (b.type === 'child_database')
          children.push({
            id: String(b.id),
            title: String((b.child_database as Json)?.title ?? ''),
            type: 'database',
          });
      }
      cursor = res.has_more && typeof res.next_cursor === 'string' ? res.next_cursor : undefined;
    } while (cursor && children.length < 500);
    return children;
  }

  /**
   * Resolves "Study/Physics" to a page id under the root (or `from`), matching titles
   * case-insensitively. Missing folders are created when `create` is set.
   */
  async resolveFolder(
    userId: string,
    path: string,
    opts: { create: boolean; from?: string },
    signal?: AbortSignal,
  ): Promise<string> {
    let current = opts.from ?? (await this.requireRoot(userId));
    for (const name of path
      .split('/')
      .map((p) => p.trim())
      .filter(Boolean)) {
      const match = (await this.childPages(userId, current, signal)).find(
        (c) => c.type === 'page' && c.title.trim().toLowerCase() === name.toLowerCase(),
      );
      if (match) {
        current = match.id;
        continue;
      }
      if (!opts.create) {
        throw new ToolError(
          'non_retryable',
          'NOTION_FOLDER_NOT_FOUND',
          `There is no folder "${name}" in the Jarvis workspace (path "${path}").`,
        );
      }
      const created = await this.call(
        userId,
        'POST',
        '/pages',
        {
          parent: { type: 'page_id', page_id: current },
          properties: { title: { title: richText(name) } },
        },
        signal,
      );
      current = String(created.id);
    }
    return current;
  }

  /** Moves a page under another page (both inside the workspace). */
  async movePage(
    userId: string,
    input: { pageId: string; toParentPageId?: string; toFolderPath?: string },
    signal?: AbortSignal,
  ): Promise<NotionPageRef> {
    const id = this.pageId(input.pageId);
    const root = await this.assertInScope(userId, id, signal);
    if (root && id === root) {
      throw new ToolError(
        'non_retryable',
        'NOTION_ROOT_LOCKED',
        'The Jarvis workspace page itself cannot be moved.',
      );
    }
    const target = input.toParentPageId
      ? this.pageId(input.toParentPageId)
      : input.toFolderPath !== undefined
        ? await this.resolveFolder(userId, input.toFolderPath, { create: true }, signal)
        : null;
    if (!target) {
      throw new ToolError(
        'non_retryable',
        'NOTION_NO_DESTINATION',
        'Say where to move the page (a folder or page).',
      );
    }
    await this.assertInScope(userId, target, signal);
    if (target === id || (root && (await this.isInside(userId, id, target, undefined, signal)))) {
      throw new ToolError(
        'non_retryable',
        'NOTION_INVALID_MOVE',
        'A page cannot be moved inside itself.',
      );
    }
    const page = await this.call(
      userId,
      'POST',
      `/pages/${id}/move`,
      { parent: { type: 'page_id', page_id: target } },
      signal,
    );
    this.forgetScope(userId);
    return toRef(
      Object.keys(page).length
        ? page
        : await this.call(userId, 'GET', `/pages/${id}`, undefined, signal),
    );
  }

  private pageId(input: string): string {
    const id = normalizePageId(input);
    if (!id)
      throw new ToolError(
        'non_retryable',
        'INVALID_PAGE_ID',
        `"${input}" is not a Notion page id or URL`,
      );
    return id;
  }

  async search(
    userId: string,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<NotionPageRef[]> {
    const root = await this.requireRoot(userId);
    const res = await this.call(
      userId,
      'POST',
      '/search',
      {
        query,
        filter: { property: 'object', value: 'page' },
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: limit,
      },
      signal,
    );
    const results = (res.results ?? []) as Json[];
    const inside = await Promise.all(
      results.map((p) => this.isInside(userId, root, String(p.id), p.parent as Json, signal)),
    );
    return results.filter((_, i) => inside[i]).map(toRef);
  }

  async readPage(userId: string, pageInput: string, maxChars: number, signal?: AbortSignal) {
    const id = this.pageId(pageInput);
    await this.assertInScope(userId, id, signal);
    const page = await this.call(userId, 'GET', `/pages/${id}`, undefined, signal);
    const blocks: Json[] = [];
    let cursor: string | undefined;
    do {
      const qs = new URLSearchParams({
        page_size: '100',
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      const res = await this.call(userId, 'GET', `/blocks/${id}/children?${qs}`, undefined, signal);
      blocks.push(...((res.results ?? []) as Json[]));
      cursor = res.has_more && typeof res.next_cursor === 'string' ? res.next_cursor : undefined;
    } while (cursor && blocks.length < READ_BLOCK_LIMIT);
    const text = blocksToText(blocks);
    return {
      ...toRef(page),
      text: text.length > maxChars ? `${text.slice(0, maxChars)}…[truncated]` : text,
      truncated: text.length > maxChars || Boolean(cursor),
    };
  }

  async createPage(
    userId: string,
    input: { title: string; content?: string; parentPageId?: string; folderPath?: string },
    signal?: AbortSignal,
  ): Promise<NotionPageRef> {
    const blocks = input.content ? markdownToBlocks(input.content) : [];
    const [first = [], ...rest] = chunkBlocks(blocks);
    // Parent: an explicit page, else a folder path under the workspace page (created as
    // needed), else the workspace page itself.
    const parentId = input.parentPageId
      ? this.pageId(input.parentPageId)
      : input.folderPath
        ? await this.resolveFolder(userId, input.folderPath, { create: true }, signal)
        : await this.defaultParent(userId);
    await this.assertInScope(userId, parentId, signal);
    const parent = { type: 'page_id', page_id: parentId };
    const page = await this.call(
      userId,
      'POST',
      '/pages',
      { parent, properties: { title: { title: richText(input.title) } }, children: first },
      signal,
    );
    for (const chunk of rest) await this.append(userId, String(page.id), chunk, signal);
    return toRef(page);
  }

  async updatePage(
    userId: string,
    input: { pageId: string; title?: string; archived?: boolean },
    signal?: AbortSignal,
  ): Promise<NotionPageRef> {
    const id = this.pageId(input.pageId);
    const root = await this.assertInScope(userId, id, signal);
    if (root && id === root && input.archived) {
      throw new ToolError(
        'non_retryable',
        'NOTION_ROOT_LOCKED',
        'The Jarvis workspace page itself cannot be deleted.',
      );
    }
    const body: Json = {};
    if (input.title !== undefined) {
      const current = await this.call(userId, 'GET', `/pages/${id}`, undefined, signal);
      body.properties = { [titlePropName(current)]: { title: richText(input.title) } };
    }
    if (input.archived !== undefined) body.archived = input.archived;
    const page = toRef(await this.call(userId, 'PATCH', `/pages/${id}`, body, signal));
    if (input.archived !== undefined) this.forgetScope(userId);
    return page;
  }

  async appendContent(
    userId: string,
    input: { pageId: string; content: string },
    signal?: AbortSignal,
  ) {
    const id = this.pageId(input.pageId);
    await this.assertInScope(userId, id, signal);
    const blocks = markdownToBlocks(input.content);
    for (const chunk of chunkBlocks(blocks)) await this.append(userId, id, chunk, signal);
    return { pageId: id, blocksAdded: blocks.length };
  }

  private async append(userId: string, id: string, children: NotionBlock[], signal?: AbortSignal) {
    await this.call(userId, 'PATCH', `/blocks/${id}/children`, { children }, signal);
  }
}
