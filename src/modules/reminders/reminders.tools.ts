import { z } from 'zod';
import { PERIODS } from '../../core/time/periods.js';
import type { AnyTool, ToolDefinition } from '../agent/tools/types.js';
import { DueAt, RecurrenceSchema } from './reminders.validation.js';

const ReminderOut = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string().nullable(),
  dueAt: z.string(),
  dueAtLocal: z.string(),
  timezone: z.string(),
  recurrence: z.unknown().nullable(),
  repeats: z.string().nullable(),
  status: z.string(),
  occurrenceCount: z.number(),
  channels: z.array(z.string()),
  lastDeliveredAt: z.string().nullable(),
  createdAt: z.string(),
});

// ── create ──────────────────────────────────────────────────────────
const CreateInput = z.object({
  title: z.string().trim().min(1).max(200).describe('What to remind about, e.g. "Call mom"'),
  dueAt: DueAt,
  notes: z.string().trim().min(1).max(2000).optional(),
  recurrence: RecurrenceSchema.optional().describe(
    'Only if the user asked for a repeating reminder',
  ),
  timeWasInferred: z
    .boolean()
    .default(false)
    .describe('true if you had to guess the time (e.g. "later", "this evening", "next week")'),
});

export const createReminderTool: ToolDefinition<typeof CreateInput, typeof ReminderOut> = {
  name: 'reminders.create',
  description:
    'Schedule a reminder delivered to the user at dueAt (optionally repeating). If the time is missing entirely, ask the user instead of guessing.',
  input: CreateInput,
  output: ReminderOut,
  risk: 'low',
  permission: 'reminders:write',
  // Automatic when the details are clear; a guessed time is confirmed with the user first.
  approval: (args) => (args.timeWasInferred ? 'confirm' : 'auto'),
  sideEffect: 'internal',
  idempotent: true,
  describeAction: (args) =>
    `Remind you "${args.title}" at ${args.dueAt}${args.recurrence ? ` (repeating ${args.recurrence.freq})` : ''}`,
  handler: async ({ timeWasInferred: _inferred, ...body }, ctx) => {
    const { reminder } = await ctx.services.reminders.create(ctx.userId, body, {
      idempotencyKey: `agent:${ctx.idempotencyKey}`,
      runId: ctx.runId,
    });
    return reminder;
  },
};

// ── update ──────────────────────────────────────────────────────────
const UpdateInput = z.object({
  id: z.uuid().describe('Reminder id (from reminders.list)'),
  title: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().min(1).max(2000).nullable().optional(),
  dueAt: DueAt.optional(),
  recurrence: RecurrenceSchema.nullable().optional().describe('null stops repeating'),
});

export const updateReminderTool: ToolDefinition<typeof UpdateInput, typeof ReminderOut> = {
  name: 'reminders.update',
  description:
    'Change a scheduled reminder (title, time, notes, repeat rule). Find the id with reminders.list first.',
  input: UpdateInput,
  output: ReminderOut,
  risk: 'low',
  permission: 'reminders:write',
  approval: 'auto',
  sideEffect: 'internal',
  idempotent: true,
  handler: async ({ id, ...patch }, ctx) => {
    const fields = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (Object.keys(fields).length === 0) throw new Error('Nothing to update');
    return ctx.services.reminders.update(ctx.userId, id, fields, ctx.requestContext, {
      type: 'agent',
      runId: ctx.runId,
    });
  },
};

// ── cancel ──────────────────────────────────────────────────────────
const IdInput = z.object({ id: z.uuid().describe('Reminder id (from reminders.list)') });

export const cancelReminderTool: ToolDefinition<typeof IdInput, typeof ReminderOut> = {
  name: 'reminders.cancel',
  description: 'Cancel a scheduled reminder. The user is asked to confirm first.',
  input: IdInput,
  output: ReminderOut,
  risk: 'medium',
  permission: 'reminders:write',
  approval: 'confirm',
  sideEffect: 'internal',
  idempotent: false,
  describeAction: async ({ id }, ctx) => {
    try {
      const r = await ctx.services.reminders.get(ctx.userId, id);
      return `Cancel reminder "${r.title}" (${r.repeats ? `${r.repeats}, next` : 'due'} ${r.dueAtLocal})`;
    } catch {
      return `Cancel reminder ${id}`;
    }
  },
  handler: async ({ id }, ctx) =>
    ctx.services.reminders.cancel(ctx.userId, id, ctx.requestContext, {
      type: 'agent',
      runId: ctx.runId,
    }),
};

// ── list ────────────────────────────────────────────────────────────
const ListInput = z.object({
  status: z.enum(['scheduled', 'delivered', 'completed', 'cancelled', 'all']).default('scheduled'),
  period: z.enum(PERIODS).optional().describe('Only reminders due in this period (user time zone)'),
  limit: z.number().int().min(1).max(50).default(20),
});
const ListOut = z.object({ count: z.number(), hasMore: z.boolean(), items: z.array(ReminderOut) });

export const listRemindersTool: ToolDefinition<typeof ListInput, typeof ListOut> = {
  name: 'reminders.list',
  description: 'List reminders, soonest first (default: upcoming scheduled ones).',
  input: ListInput,
  output: ListOut,
  risk: 'read',
  permission: 'reminders:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async (query, ctx) => {
    const page = await ctx.services.reminders.list(ctx.userId, query);
    return { count: page.items.length, hasMore: page.nextCursor !== null, items: page.items };
  },
};

// ── deliver now ─────────────────────────────────────────────────────
export const deliverReminderTool: ToolDefinition<typeof IdInput, typeof ReminderOut> = {
  name: 'reminders.deliverNow',
  description:
    'Deliver a scheduled reminder immediately instead of waiting (a repeating one then continues with its next occurrence).',
  input: IdInput,
  output: ReminderOut,
  risk: 'low',
  permission: 'reminders:write',
  approval: 'auto',
  sideEffect: 'internal',
  idempotent: false,
  handler: async ({ id }, ctx) => ctx.services.reminders.deliverNow(ctx.userId, id),
};

export const reminderTools: AnyTool[] = [
  createReminderTool,
  updateReminderTool,
  cancelReminderTool,
  listRemindersTool,
  deliverReminderTool,
] as AnyTool[];
