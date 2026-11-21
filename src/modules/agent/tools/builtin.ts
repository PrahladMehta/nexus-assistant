import { DateTime } from 'luxon';
import { z } from 'zod';
import { TimeZone } from '../../settings/settings.validation.js';
import type { ToolDefinition } from './types.js';

const TimeInput = z.object({
  timezone: TimeZone.optional().describe(
    "IANA zone, e.g. Asia/Tokyo. Omit for the user's own zone.",
  ),
});
const TimeOutput = z.object({
  iso: z.string(),
  local: z.string(),
  timezone: z.string(),
  weekday: z.string(),
  utcOffset: z.string(),
});

export const systemTimeTool: ToolDefinition<typeof TimeInput, typeof TimeOutput> = {
  name: 'system.time',
  description:
    "Current date and time in a time zone (default: the user's). Use for questions about the current time elsewhere or to anchor date calculations.",
  input: TimeInput,
  output: TimeOutput,
  risk: 'read',
  permission: 'system:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async ({ timezone }, ctx) => {
    const zone = timezone ?? ctx.settings.timezone;
    const dt = DateTime.fromJSDate(ctx.clock.now(), { zone });
    return {
      iso: dt.toISO()!,
      local: dt.toFormat('cccc, d LLLL yyyy HH:mm'),
      timezone: zone,
      weekday: dt.toFormat('cccc'),
      utcOffset: dt.toFormat('ZZ'),
    };
  },
};

const SearchInput = z.object({
  query: z.string().trim().min(2).max(200).describe('Words to look for in past messages'),
  limit: z.number().int().min(1).max(20).default(10),
});
const SearchOutput = z.object({
  matches: z.array(
    z.object({ conversationId: z.string(), role: z.string(), excerpt: z.string(), at: z.string() }),
  ),
});

export const conversationSearchTool: ToolDefinition<typeof SearchInput, typeof SearchOutput> = {
  name: 'conversation.search',
  description:
    'Search the user\'s past messages with Jarvis (all conversations) for a phrase. Use when the user refers to something discussed earlier ("what did I say about…").',
  input: SearchInput,
  output: SearchOutput,
  risk: 'read',
  permission: 'conversations:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async ({ query, limit }, ctx) => {
    const found = await ctx.services.conversations.searchMessages(ctx.userId, query, limit);
    return {
      matches: found.map((m) => ({
        conversationId: m.conversationId,
        role: m.role,
        excerpt: excerpt(m.content, query),
        at: m.createdAt,
      })),
    };
  },
};

function excerpt(text: string, query: string, radius = 120): string {
  const i = text.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, i - radius);
  return `${start > 0 ? '…' : ''}${text.slice(start, i + query.length + radius)}${i + query.length + radius < text.length ? '…' : ''}`;
}
