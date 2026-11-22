import { z } from 'zod';
import type { AnyTool, ToolDefinition } from '../agent/tools/types.js';

const Kind = z
  .enum(['preference', 'fact', 'person', 'instruction'])
  .describe(
    'preference = likes/dislikes/how they want things; fact = about their life; person = someone they know; instruction = standing rule for Jarvis',
  );
const MemoryOut = z.object({
  id: z.string(),
  kind: z.string(),
  content: z.string(),
  source: z.string(),
  pinned: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});

const SECRET_PATTERN = /\b(password|passcode|pin|cvv|otp)\b|\b\d{13,19}\b/i;

const RememberInput = z.object({
  content: z
    .string()
    .trim()
    .min(3)
    .max(500)
    .describe('One self-contained statement, e.g. "Prefers aisle seats"'),
  kind: Kind,
  explicit: z.boolean().describe('true only if the user asked you to remember it'),
});

export const rememberTool: ToolDefinition<typeof RememberInput, typeof MemoryOut> = {
  name: 'memory.remember',
  description:
    'Save a lasting fact or preference about the user for future conversations. Use when the user says "remember…", or for clearly stable preferences. Never store secrets (passwords, card numbers).',
  input: RememberInput,
  output: MemoryOut,
  risk: 'low',
  permission: 'memory:write',
  approval: 'auto',
  // A memory influences every future run: never let injected content plant one silently.
  confirmIfTainted: true,
  sideEffect: 'internal',
  idempotent: true,
  describeAction: (a) => `Remember (${a.kind}): "${a.content}"`,
  handler: async (a, ctx) => {
    if (SECRET_PATTERN.test(a.content)) {
      throw new Error(
        'That looks like a secret — Jarvis does not store passwords, PINs or card numbers.',
      );
    }
    const { memory } = await ctx.services.memory.remember(
      ctx.userId,
      {
        content: a.content,
        kind: a.kind,
        source: a.explicit ? 'explicit' : 'inferred',
        runId: ctx.runId,
      },
      ctx.requestContext,
    );
    return memory;
  },
};

const RecallInput = z.object({
  query: z.string().trim().min(2).max(300),
  limit: z.number().int().min(1).max(20).default(8),
});
const RecallOut = z.object({ memories: z.array(MemoryOut) });

export const recallTool: ToolDefinition<typeof RecallInput, typeof RecallOut> = {
  name: 'memory.recall',
  description: 'Look up what Jarvis remembers about the user on a topic (semantic search).',
  input: RecallInput,
  output: RecallOut,
  risk: 'read',
  permission: 'memory:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async ({ query, limit }, ctx) => ({
    memories: (await ctx.services.memory.search(ctx.userId, query, limit)).map((m) => ({
      id: m.id,
      kind: m.kind,
      content: m.content,
      source: m.source,
      pinned: m.pinned,
      createdAt: m.createdAt.toISOString(),
      updatedAt: m.updatedAt.toISOString(),
      lastUsedAt: m.lastUsedAt?.toISOString() ?? null,
    })),
  }),
};

const ForgetInput = z.object({ memoryId: z.uuid() });

export const forgetTool: ToolDefinition<typeof ForgetInput, typeof MemoryOut> = {
  name: 'memory.forget',
  description:
    'Delete something Jarvis remembers (find its id with memory.recall). The user confirms first.',
  input: ForgetInput,
  output: MemoryOut,
  risk: 'medium',
  permission: 'memory:write',
  approval: 'confirm',
  sideEffect: 'internal',
  idempotent: false,
  describeAction: async ({ memoryId }, ctx) => {
    try {
      return `Forget: "${(await ctx.services.memory.get(ctx.userId, memoryId)).content}"`;
    } catch {
      return `Forget memory ${memoryId}`;
    }
  },
  handler: async ({ memoryId }, ctx) =>
    ctx.services.memory.forget(ctx.userId, memoryId, ctx.requestContext, {
      type: 'agent',
      runId: ctx.runId,
    }),
};

const KnowledgeInput = z.object({
  query: z.string().trim().min(2).max(300),
  limit: z.number().int().min(1).max(10).default(5),
});
const KnowledgeOut = z.object({
  results: z.array(
    z.object({
      title: z.string().nullable(),
      sourceType: z.string(),
      sourceId: z.string(),
      sourceUrl: z.string().nullable(),
      content: z.string(),
      similarity: z.number(),
    }),
  ),
});

export const knowledgeSearchTool: ToolDefinition<typeof KnowledgeInput, typeof KnowledgeOut> = {
  name: 'knowledge.search',
  description:
    'Semantic search over content the user saved with Jarvis (web page summaries, notes Jarvis created).',
  input: KnowledgeInput,
  output: KnowledgeOut,
  risk: 'read',
  permission: 'knowledge:read',
  approval: 'auto',
  sideEffect: 'none',
  // Saved web summaries originate from untrusted pages.
  ingestsUntrustedContent: true,
  idempotent: true,
  handler: async ({ query, limit }, ctx) => ({
    results: await ctx.services.knowledge.search(ctx.userId, query, limit),
  }),
};

export const memoryTools: AnyTool[] = [
  rememberTool,
  recallTool,
  forgetTool,
  knowledgeSearchTool,
] as AnyTool[];
