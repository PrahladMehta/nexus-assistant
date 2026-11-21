import { z } from 'zod';
import { analyzeUntrusted } from '../agent/quarantine.js';
import {
  ToolError,
  type AnyTool,
  type ToolContext,
  type ToolDefinition,
} from '../agent/tools/types.js';

const Address = z.email().max(254);
const Recipients = z.array(Address).max(50);
const GmailQuery = z
  .string()
  .trim()
  .max(300)
  .describe('Gmail search syntax, e.g. "is:unread newer_than:2d", "from:alice subject:invoice"');
const ThreadId = z.string().regex(/^[A-Za-z0-9]{6,64}$/, 'Gmail thread id');

const Summary = z.object({
  id: z.string(),
  threadId: z.string(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  subject: z.string().nullable(),
  date: z.string().nullable(),
  snippet: z.string(),
  unread: z.boolean(),
});

// ── search / read ──────────────────────────────────────────────────
const SearchInput = z.object({
  query: GmailQuery,
  maxResults: z.number().int().min(1).max(20).default(10),
});
const SearchOut = z.object({ messages: z.array(Summary) });

export const gmailSearchTool: ToolDefinition<typeof SearchInput, typeof SearchOut> = {
  name: 'gmail.search',
  description:
    "Search the user's Gmail. Returns sender, subject, date, snippet and thread ids (newest first).",
  input: SearchInput,
  output: SearchOut,
  risk: 'read',
  permission: 'gmail:read',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'none',
  ingestsUntrustedContent: true,
  idempotent: true,
  handler: async ({ query, maxResults }, ctx) => ({
    messages: await ctx.services.gmail.search(ctx.userId, query, maxResults, ctx.signal),
  }),
};

const ReadInput = z.object({
  threadId: ThreadId,
  maxCharsPerMessage: z.number().int().min(200).max(8000).default(3000),
});
const ReadOut = z.object({
  threadId: z.string(),
  subject: z.string().nullable(),
  messages: z.array(Summary.extend({ body: z.string(), messageIdHeader: z.string().nullable() })),
});

export const gmailReadThreadTool: ToolDefinition<typeof ReadInput, typeof ReadOut> = {
  name: 'gmail.readThread',
  description:
    'Read all messages of an email thread (plain text, truncated). Prefer gmail.summarize for long threads.',
  input: ReadInput,
  output: ReadOut,
  risk: 'read',
  permission: 'gmail:read',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'none',
  ingestsUntrustedContent: true,
  idempotent: true,
  handler: async ({ threadId, maxCharsPerMessage }, ctx) =>
    ctx.services.gmail.readThread(ctx.userId, threadId, maxCharsPerMessage, ctx.signal),
};

// ── summarise / action items (quarantined LLM) ─────────────────────
const SelectInput = z
  .object({
    query: GmailQuery.optional().describe(
      'Which emails (Gmail search); e.g. "is:unread newer_than:1d"',
    ),
    threadIds: z.array(ThreadId).min(1).max(10).optional(),
    maxThreads: z.number().int().min(1).max(10).default(5),
  })
  .refine((v) => v.query || v.threadIds, 'Give a query or threadIds');

async function loadThreads(args: z.output<typeof SelectInput>, ctx: ToolContext) {
  let ids = args.threadIds;
  if (!ids) {
    const found = await ctx.services.gmail.search(ctx.userId, args.query!, 20, ctx.signal);
    ids = [...new Set(found.map((m) => m.threadId))];
  }
  const threads = [];
  for (const id of ids.slice(0, args.maxThreads)) {
    threads.push(await ctx.services.gmail.readThread(ctx.userId, id, 4000, ctx.signal));
  }
  const text = threads
    .map((t) =>
      [
        `### Thread ${t.threadId}: ${t.subject ?? '(no subject)'}`,
        ...t.messages.map((m) => `From: ${m.from}\nDate: ${m.date}\n${m.body}`),
      ].join('\n\n'),
    )
    .join('\n\n---\n\n');
  return { threads, text };
}

const SummaryOut = z.object({
  overview: z.string().max(2000),
  threads: z
    .array(
      z.object({
        threadId: z.string(),
        subject: z.string(),
        gist: z.string().max(600),
        needsReply: z.boolean(),
      }),
    )
    .max(10),
});

export const gmailSummarizeTool: ToolDefinition<typeof SelectInput, typeof SummaryOut> = {
  name: 'gmail.summarize',
  description:
    'Summarise email threads (by Gmail query or thread ids): an overview plus a gist per thread and whether it needs a reply.',
  input: SelectInput,
  output: SummaryOut,
  risk: 'read',
  permission: 'gmail:read',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'none',
  ingestsUntrustedContent: true,
  idempotent: true,
  timeoutMs: 60_000,
  handler: async (args, ctx) => {
    const { threads, text } = await loadThreads(args, ctx);
    if (!threads.length) return { overview: 'No matching emails.', threads: [] };
    return analyzeUntrusted(ctx.llm, {
      schema: SummaryOut,
      task: 'Summarise these email threads for the mailbox owner. For each thread give its id, subject, a short gist and whether the owner needs to reply.',
      source: 'gmail',
      content: text,
      signal: ctx.signal,
    });
  },
};

const ActionItemsOut = z.object({
  items: z
    .array(
      z.object({
        task: z.string().max(300),
        dueDate: z.string().nullable().describe('YYYY-MM-DD if a deadline is stated'),
        requestedBy: z.string().nullable(),
        threadId: z.string(),
      }),
    )
    .max(30),
});

export const gmailActionItemsTool: ToolDefinition<typeof SelectInput, typeof ActionItemsOut> = {
  name: 'gmail.extractActionItems',
  description:
    'Extract the tasks the user is asked to do in email threads (with deadlines and who asked).',
  input: SelectInput,
  output: ActionItemsOut,
  risk: 'read',
  permission: 'gmail:read',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'none',
  ingestsUntrustedContent: true,
  idempotent: true,
  timeoutMs: 60_000,
  handler: async (args, ctx) => {
    const { threads, text } = await loadThreads(args, ctx);
    if (!threads.length) return { items: [] };
    return analyzeUntrusted(ctx.llm, {
      schema: ActionItemsOut,
      task: 'List concrete action items the mailbox owner is asked to do in these threads. Only include real requests; skip newsletters and FYIs.',
      source: 'gmail',
      content: text,
      signal: ctx.signal,
    });
  },
};

// ── draft / send ───────────────────────────────────────────────────
const EmailInput = z.object({
  to: Recipients.min(1),
  cc: Recipients.optional(),
  bcc: Recipients.optional(),
  subject: z.string().trim().min(1).max(250),
  body: z.string().min(1).max(20_000).describe('Plain-text body, written as the user'),
  replyToThreadId: ThreadId.optional().describe('Reply within this thread'),
});
const SentOut = z.object({ id: z.string(), threadId: z.string(), alreadyExisted: z.boolean() });
const DraftOut = SentOut.extend({ draftId: z.string().nullable() });

function describeEmail(a: z.output<typeof EmailInput>): string {
  const recipients = [
    `to ${a.to.join(', ')}`,
    a.cc?.length ? `cc ${a.cc.join(', ')}` : '',
    a.bcc?.length ? `bcc ${a.bcc.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  const preview = a.body.length > 500 ? `${a.body.slice(0, 500)}…` : a.body;
  return `Send email ${recipients}${a.replyToThreadId ? ' (reply in thread)' : ''}\nSubject: ${a.subject}\n\n${preview}`;
}

export const gmailDraftTool: ToolDefinition<typeof EmailInput, typeof DraftOut> = {
  name: 'gmail.draft',
  description:
    'Create a Gmail draft (NOT sent). Use this when the user asks to draft or prepare an email.',
  input: EmailInput,
  output: DraftOut,
  risk: 'low',
  permission: 'gmail:compose',
  approval: 'auto',
  requiresIntegration: 'google',
  sideEffect: 'external',
  // Drafts carry a deterministic Message-ID and are looked up before creating.
  idempotent: true,
  handler: async (args, ctx) =>
    ctx.services.gmail.createDraft(ctx.userId, args, {
      idempotencyKey: ctx.idempotencyKey,
      attempt: ctx.attempt,
      signal: ctx.signal,
    }),
};

export const gmailSendTool: ToolDefinition<typeof EmailInput, typeof SentOut> = {
  name: 'gmail.send',
  description:
    "Send an email. Always requires the user's explicit approval of the exact message, which the system requests.",
  input: EmailInput,
  output: SentOut,
  risk: 'high',
  permission: 'gmail:send',
  approval: 'approve',
  relaxable: false,
  requiresIntegration: 'google',
  sideEffect: 'external',
  crossesTrustBoundary: true,
  // Safe to retry: an earlier successful attempt is found by its Message-ID and not resent.
  idempotent: true,
  maxAttempts: 2,
  maxCallsPerRun: 3,
  timeoutMs: 30_000,
  describeAction: (args) => describeEmail(args),
  handler: async (args, ctx) => {
    if (args.to.length + (args.cc?.length ?? 0) + (args.bcc?.length ?? 0) === 0) {
      throw new ToolError('non_retryable', 'NO_RECIPIENTS', 'No recipients');
    }
    return ctx.services.gmail.send(ctx.userId, args, {
      idempotencyKey: ctx.idempotencyKey,
      attempt: ctx.attempt,
      signal: ctx.signal,
    });
  },
};

export const gmailTools: AnyTool[] = [
  gmailSearchTool,
  gmailReadThreadTool,
  gmailSummarizeTool,
  gmailActionItemsTool,
  gmailDraftTool,
  gmailSendTool,
] as AnyTool[];
