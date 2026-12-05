import { z } from 'zod';
import { UnsafeUrlError } from '../../core/security/safe-fetch.js';
import { ToolError, type AnyTool, type ToolDefinition } from '../agent/tools/types.js';

const PageRef = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  lastEditedAt: z.string().nullable(),
});
const PageId = z.string().trim().min(8).max(300).describe('Notion page id or page URL');
const Markdown = z
  .string()
  .max(50_000)
  .describe(
    'Markdown: # headings, paragraphs, - bullets, 1. lists, - [ ] to-dos, > quotes, ``` code',
  );

/** Web-reading failures become tool errors the planner can explain to the user. */
export function webError(err: unknown): never {
  if (err instanceof UnsafeUrlError) {
    const retryable =
      err.code === 'TIMEOUT' ||
      err.code === 'NETWORK' ||
      (err.code === 'HTTP_ERROR' && (err.status ?? 0) >= 500);
    throw new ToolError(retryable ? 'retryable' : 'non_retryable', `WEB_${err.code}`, err.message);
  }
  throw err;
}

// ── search / read ──────────────────────────────────────────────────
const SearchInput = z.object({
  query: z
    .string()
    .trim()
    .max(200)
    .describe('Words in the page title; empty string lists recent pages'),
  limit: z.number().int().min(1).max(25).default(10),
});
const SearchOut = z.object({ pages: z.array(PageRef) });

export const notionSearchTool: ToolDefinition<typeof SearchInput, typeof SearchOut> = {
  name: 'notion.searchPages',
  description:
    "Find pages in the user's Notion that are shared with Jarvis, by title. Returns ids and URLs.",
  input: SearchInput,
  output: SearchOut,
  risk: 'read',
  permission: 'notion:read',
  approval: 'auto',
  requiresIntegration: 'notion',
  sideEffect: 'none',
  idempotent: true,
  handler: async ({ query, limit }, ctx) => ({
    pages: await ctx.services.notion.search(ctx.userId, query, limit, ctx.signal),
  }),
};

const ReadInput = z.object({
  pageId: PageId,
  maxChars: z.number().int().min(500).max(20_000).default(8_000),
});
const ReadOut = PageRef.extend({ text: z.string(), truncated: z.boolean() });

export const notionReadTool: ToolDefinition<typeof ReadInput, typeof ReadOut> = {
  name: 'notion.readPage',
  description: 'Read the text content of a Notion page (as Markdown).',
  input: ReadInput,
  output: ReadOut,
  risk: 'read',
  permission: 'notion:read',
  approval: 'auto',
  requiresIntegration: 'notion',
  sideEffect: 'none',
  // Pages may contain text written by others (shared docs, web clippings).
  ingestsUntrustedContent: true,
  idempotent: true,
  handler: async ({ pageId, maxChars }, ctx) =>
    ctx.services.notion.readPage(ctx.userId, pageId, maxChars, ctx.signal),
};

// ── create / update / append ───────────────────────────────────────
const CreateInput = z.object({
  title: z.string().trim().min(1).max(200),
  content: Markdown.optional(),
  parentPageId: PageId.optional().describe("Parent page; omit to use the user's default location"),
});

export const notionCreateTool: ToolDefinition<typeof CreateInput, typeof PageRef> = {
  name: 'notion.createPage',
  description: 'Create a new Notion page (a note) with a title and Markdown content.',
  input: CreateInput,
  output: PageRef,
  risk: 'low',
  permission: 'notion:write',
  approval: 'auto',
  requiresIntegration: 'notion',
  sideEffect: 'external',
  // Notion has no idempotency keys: never retried blindly (a timeout is an unknown outcome).
  idempotent: false,
  handler: async (args, ctx) => {
    const page = await ctx.services.notion.createPage(ctx.userId, args, ctx.signal);
    if (args.content) {
      await ctx.services.knowledge
        .index(ctx.userId, {
          sourceType: 'notion_page',
          sourceId: page.id,
          sourceUrl: page.url,
          title: args.title,
          text: args.content,
        })
        .catch((err: unknown) => ctx.logger.warn({ err }, 'knowledge indexing failed'));
    }
    return page;
  },
};

const UpdateInput = z.object({
  pageId: PageId,
  title: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional().describe('true moves the page to Trash'),
});

export const notionUpdateTool: ToolDefinition<typeof UpdateInput, typeof PageRef> = {
  name: 'notion.updatePage',
  description: 'Rename a Notion page or move it to/from Trash (archived).',
  input: UpdateInput,
  output: PageRef,
  risk: 'medium',
  permission: 'notion:write',
  // Renaming is harmless; trashing a page needs the user's confirmation.
  approval: (args) => (args.archived ? 'confirm' : 'auto'),
  requiresIntegration: 'notion',
  sideEffect: 'external',
  idempotent: true,
  describeAction: (args) =>
    args.archived
      ? `Move Notion page ${args.pageId} to Trash`
      : `Rename Notion page ${args.pageId} to "${args.title}"`,
  handler: async (args, ctx) => {
    if (args.title === undefined && args.archived === undefined) {
      throw new ToolError(
        'non_retryable',
        'NOTHING_TO_UPDATE',
        'Give a new title or archived flag',
      );
    }
    return ctx.services.notion.updatePage(ctx.userId, args, ctx.signal);
  },
};

const AppendInput = z.object({ pageId: PageId, content: Markdown });
const AppendOut = z.object({ pageId: z.string(), blocksAdded: z.number() });

export const notionAppendTool: ToolDefinition<typeof AppendInput, typeof AppendOut> = {
  name: 'notion.appendContent',
  description: 'Add Markdown content to the end of an existing Notion page.',
  input: AppendInput,
  output: AppendOut,
  risk: 'low',
  permission: 'notion:write',
  approval: 'auto',
  requiresIntegration: 'notion',
  sideEffect: 'external',
  idempotent: false,
  handler: async (args, ctx) => ctx.services.notion.appendContent(ctx.userId, args, ctx.signal),
};

// ── save URL + summary ─────────────────────────────────────────────
const SaveInput = z.object({
  url: z.url().describe('Web page to read'),
  title: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Note title; defaults to the page title'),
  parentPageId: PageId.optional(),
  note: z.string().trim().max(2000).optional().describe("The user's own comment to include"),
});
const SaveOut = PageRef.extend({
  sourceUrl: z.string(),
  summary: z.string(),
  keyPoints: z.array(z.string()),
});

export const notionSaveUrlTool: ToolDefinition<typeof SaveInput, typeof SaveOut> = {
  name: 'notion.saveUrlSummary',
  description:
    'Read a web page, summarise it, and save the summary (with key points and the source link) as a new Notion page.',
  input: SaveInput,
  output: SaveOut,
  risk: 'low',
  permission: 'notion:write',
  approval: 'auto',
  requiresIntegration: 'notion',
  sideEffect: 'external',
  ingestsUntrustedContent: true,
  idempotent: false,
  timeoutMs: 60_000,
  handler: async (args, ctx) => {
    const page = await ctx.services.web.read(args.url, ctx.signal).catch(webError);
    if (!page.text)
      throw new ToolError('non_retryable', 'WEB_EMPTY', 'The page has no readable text');
    const summary = await ctx.services.web.summarize(page, ctx.llm, ctx.signal);
    const content = [
      `Source: ${page.url}`,
      args.note ? `\n> ${args.note.replace(/\n/g, ' ')}` : '',
      '',
      '## Summary',
      summary.summary,
      ...(summary.keyPoints.length
        ? ['', '## Key points', ...summary.keyPoints.map((p) => `- ${p}`)]
        : []),
    ].join('\n');
    const created = await ctx.services.notion.createPage(
      ctx.userId,
      { title: args.title ?? summary.title, content, parentPageId: args.parentPageId },
      ctx.signal,
    );
    // Best effort: make the saved summary findable with knowledge.search later.
    await ctx.services.knowledge
      .index(ctx.userId, {
        sourceType: 'url',
        sourceId: page.url,
        sourceUrl: page.url,
        title: args.title ?? summary.title,
        text: [summary.summary, ...summary.keyPoints].join('\n'),
      })
      .catch((err: unknown) => ctx.logger.warn({ err }, 'knowledge indexing failed'));
    return {
      ...created,
      sourceUrl: page.url,
      summary: summary.summary,
      keyPoints: summary.keyPoints,
    };
  },
};

// ── web.read (no integration needed) ───────────────────────────────
const WebInput = z.object({ url: z.url() });
const WebOut = z.object({
  url: z.string(),
  title: z.string(),
  siteName: z.string().nullable(),
  summary: z.string(),
  keyPoints: z.array(z.string()),
});

export const webReadTool: ToolDefinition<typeof WebInput, typeof WebOut> = {
  name: 'web.read',
  description: 'Read a public web page and return its title, a summary and key points.',
  input: WebInput,
  output: WebOut,
  risk: 'read',
  permission: 'web:read',
  approval: 'auto',
  sideEffect: 'none',
  ingestsUntrustedContent: true,
  idempotent: true,
  timeoutMs: 45_000,
  handler: async ({ url }, ctx) => {
    const page = await ctx.services.web.read(url, ctx.signal).catch(webError);
    if (!page.text)
      throw new ToolError('non_retryable', 'WEB_EMPTY', 'The page has no readable text');
    const summary = await ctx.services.web.summarize(page, ctx.llm, ctx.signal);
    return {
      url: page.url,
      title: summary.title,
      siteName: page.siteName,
      summary: summary.summary,
      keyPoints: summary.keyPoints,
    };
  },
};

export const notionTools: AnyTool[] = [
  notionSearchTool,
  notionReadTool,
  notionCreateTool,
  notionUpdateTool,
  notionAppendTool,
  notionSaveUrlTool,
] as AnyTool[];
