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

const NOTION_VERSION = '2022-06-28';
const TIMEOUT_MS = 15_000;
const READ_BLOCK_LIMIT = 300;

export interface NotionPageRef {
  id: string;
  title: string;
  url: string;
  lastEditedAt: string | null;
}

type Json = Record<string, unknown>;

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
    return ((res.results ?? []) as Json[]).map(toRef);
  }

  async readPage(userId: string, pageInput: string, maxChars: number, signal?: AbortSignal) {
    const id = this.pageId(pageInput);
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
    input: { title: string; content?: string; parentPageId?: string },
    signal?: AbortSignal,
  ): Promise<NotionPageRef> {
    const blocks = input.content ? markdownToBlocks(input.content) : [];
    const [first = [], ...rest] = chunkBlocks(blocks);
    const metadata = await this.integrations.metadata(userId, 'notion');
    const parentId = input.parentPageId ?? metadata.defaultParentPageId;
    const parent = parentId
      ? { type: 'page_id', page_id: this.pageId(parentId) }
      : { type: 'workspace', workspace: true };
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
    const body: Json = {};
    if (input.title !== undefined) {
      const current = await this.call(userId, 'GET', `/pages/${id}`, undefined, signal);
      body.properties = { [titlePropName(current)]: { title: richText(input.title) } };
    }
    if (input.archived !== undefined) body.archived = input.archived;
    return toRef(await this.call(userId, 'PATCH', `/pages/${id}`, body, signal));
  }

  async appendContent(
    userId: string,
    input: { pageId: string; content: string },
    signal?: AbortSignal,
  ) {
    const id = this.pageId(input.pageId);
    const blocks = markdownToBlocks(input.content);
    for (const chunk of chunkBlocks(blocks)) await this.append(userId, id, chunk, signal);
    return { pageId: id, blocksAdded: blocks.length };
  }

  private async append(userId: string, id: string, children: NotionBlock[], signal?: AbortSignal) {
    await this.call(userId, 'PATCH', `/blocks/${id}/children`, { children }, signal);
  }
}
