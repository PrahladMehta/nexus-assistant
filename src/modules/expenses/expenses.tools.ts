import { z } from 'zod';
import { formatMoney, toMinorUnits } from '../../core/money.js';
import { PERIODS } from '../../core/time/periods.js';
import { CurrencyCode } from '../settings/settings.validation.js';
import type { AnyTool, ToolDefinition } from '../agent/tools/types.js';
import { Amount, CategoryRef, IsoDate } from './expenses.validation.js';
import type { Expense } from './expenses.types.js';

/**
 * Agent tools for expenses. They call ExpensesService — the same business rules,
 * validation and ownership checks as the REST API.
 */

const BUILT_IN =
  'food, groceries, transport, rent, utilities, shopping, health, entertainment, travel, subscriptions, education, other';

const ExpenseOut = z.object({
  id: z.string(),
  amount: z.string(),
  currency: z.string(),
  category: z.object({ slug: z.string(), name: z.string() }),
  description: z.string(),
  merchant: z.string().nullable(),
  paymentMethod: z.string().nullable(),
  notes: z.string().nullable(),
  tags: z.array(z.string()),
  spentAt: z.string(),
  spentOn: z.string(),
  source: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const Compact = z.object({
  id: z.string(),
  date: z.string(),
  amount: z.string(),
  currency: z.string(),
  category: z.string(),
  description: z.string(),
  merchant: z.string().nullable(),
});
const compact = (e: Expense): z.infer<typeof Compact> => ({
  id: e.id,
  date: e.spentOn,
  amount: e.amount,
  currency: e.currency,
  category: e.category.slug,
  description: e.description,
  merchant: e.merchant,
});

const Range = {
  period: z
    .enum(PERIODS)
    .optional()
    .describe('Calendar period in the user time zone; preferred over from/to'),
  from: IsoDate.optional().describe('Inclusive start date YYYY-MM-DD'),
  to: IsoDate.optional().describe('Inclusive end date YYYY-MM-DD'),
};

const ListOut = z.object({
  range: z.object({ from: z.string(), to: z.string() }).nullable(),
  count: z.number(),
  hasMore: z.boolean(),
  items: z.array(Compact),
});

// ── add ─────────────────────────────────────────────────────────────
const AddInput = z.object({
  amount: Amount,
  currency: CurrencyCode.optional().describe("ISO 4217; omit to use the user's default currency"),
  category: CategoryRef.optional().describe(
    `One of: ${BUILT_IN} (or a custom category). Default "other".`,
  ),
  description: z.string().trim().min(1).max(300).describe('What it was for, e.g. "Lunch"'),
  merchant: z.string().trim().min(1).max(120).optional(),
  paymentMethod: z.string().trim().min(1).max(60).optional(),
  notes: z.string().trim().min(1).max(1000).optional(),
  tags: z.array(z.string().trim().toLowerCase().min(1).max(40)).max(10).optional(),
  date: IsoDate.optional().describe('Local date YYYY-MM-DD if not today'),
  spentAt: z.iso.datetime({ offset: true }).optional().describe('Exact time with offset, if known'),
});

export const addExpenseTool: ToolDefinition<typeof AddInput, typeof ExpenseOut> = {
  name: 'expenses.add',
  description:
    'Record an expense the user made. Returns the stored expense (amount is a decimal string).',
  input: AddInput,
  output: ExpenseOut,
  risk: 'low',
  permission: 'expenses:write',
  approval: 'auto',
  sideEffect: 'internal',
  // The step's idempotency key is stored on the expense, so a retry never duplicates it.
  idempotent: true,
  handler: async (args, ctx) => {
    const { expense } = await ctx.services.expenses.create(ctx.userId, args, {
      source: 'agent',
      idempotencyKey: `agent:${ctx.idempotencyKey}`,
      agentRunId: ctx.runId,
    });
    return expense;
  },
  verify: async (args, output, ctx) => {
    const stored = await ctx.services.expenses.get(ctx.userId, output.id);
    const expected = toMinorUnits(args.amount, stored.currency);
    return toMinorUnits(stored.amount, stored.currency) === expected
      ? { ok: true }
      : {
          ok: false,
          message: `Stored amount ${stored.amount} does not match requested ${args.amount}`,
        };
  },
};

// ── update ──────────────────────────────────────────────────────────
const UpdateInput = AddInput.partial().extend({
  id: z.uuid().describe('Expense id (from expenses.list or expenses.search)'),
  merchant: z.string().trim().min(1).max(120).nullable().optional(),
  notes: z.string().trim().min(1).max(1000).nullable().optional(),
});

export const updateExpenseTool: ToolDefinition<typeof UpdateInput, typeof ExpenseOut> = {
  name: 'expenses.update',
  description:
    'Change fields of an existing expense (amount, category, description, date, …). Find the id first.',
  input: UpdateInput,
  output: ExpenseOut,
  risk: 'low',
  permission: 'expenses:write',
  approval: 'auto',
  sideEffect: 'internal',
  idempotent: true,
  handler: async ({ id, ...patch }, ctx) => {
    const fields = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (Object.keys(fields).length === 0) throw new Error('Nothing to update');
    return ctx.services.expenses.update(ctx.userId, id, fields, ctx.requestContext, {
      type: 'agent',
      runId: ctx.runId,
    });
  },
};

// ── delete ──────────────────────────────────────────────────────────
const DeleteInput = z.object({ id: z.uuid().describe('Expense id to delete') });
const DeleteOut = z.object({ deleted: z.literal(true), expense: Compact });

export const deleteExpenseTool: ToolDefinition<typeof DeleteInput, typeof DeleteOut> = {
  name: 'expenses.delete',
  description: 'Delete an expense. The user is asked to confirm first. Find the id first.',
  input: DeleteInput,
  output: DeleteOut,
  risk: 'medium',
  permission: 'expenses:write',
  approval: 'confirm',
  sideEffect: 'internal',
  idempotent: false,
  describeAction: async ({ id }, ctx) => {
    try {
      const e = await ctx.services.expenses.get(ctx.userId, id);
      const amount = formatMoney(
        toMinorUnits(e.amount, e.currency),
        e.currency,
        ctx.settings.locale,
      );
      return `Delete expense: ${amount} · ${e.description} (${e.category.name}) on ${e.spentOn}`;
    } catch {
      return `Delete expense ${id}`;
    }
  },
  handler: async ({ id }, ctx) => {
    const expense = await ctx.services.expenses.remove(ctx.userId, id, ctx.requestContext, {
      type: 'agent',
      runId: ctx.runId,
    });
    return { deleted: true as const, expense: compact(expense) };
  },
};

// ── list / search ──────────────────────────────────────────────────
const ListInput = z.object({
  ...Range,
  category: CategoryRef.optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

export const listExpensesTool: ToolDefinition<typeof ListInput, typeof ListOut> = {
  name: 'expenses.list',
  description:
    'List expenses, newest first, optionally for a period (e.g. this_month) and/or category. For totals use expenses.summary.',
  input: ListInput,
  output: ListOut,
  risk: 'read',
  permission: 'expenses:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async ({ limit, ...filter }, ctx) => {
    const page = await ctx.services.expenses.list(ctx.userId, { ...filter, limit });
    return {
      range: page.range,
      count: page.items.length,
      hasMore: page.nextCursor !== null,
      items: page.items.map(compact),
    };
  },
};

const SearchInput = z.object({
  query: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .describe('Text to find in description, merchant or notes'),
  ...Range,
  limit: z.number().int().min(1).max(50).default(20),
});

export const searchExpensesTool: ToolDefinition<typeof SearchInput, typeof ListOut> = {
  name: 'expenses.search',
  description:
    'Find expenses whose description, merchant or notes contain some text (e.g. "uber", "rent").',
  input: SearchInput,
  output: ListOut,
  risk: 'read',
  permission: 'expenses:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async ({ query, limit, ...range }, ctx) => {
    const page = await ctx.services.expenses.list(ctx.userId, { ...range, q: query, limit });
    return {
      range: page.range,
      count: page.items.length,
      hasMore: page.nextCursor !== null,
      items: page.items.map(compact),
    };
  },
};

// ── summary ─────────────────────────────────────────────────────────
const SummaryInput = z.object(Range);
const SummaryOut = z.object({
  from: z.string(),
  to: z.string(),
  currencies: z.array(
    z.object({
      currency: z.string(),
      total: z.string(),
      count: z.number(),
      byCategory: z.array(
        z.object({
          slug: z.string(),
          name: z.string(),
          total: z.string(),
          count: z.number(),
          sharePercent: z.number(),
        }),
      ),
      byDay: z.array(z.object({ date: z.string(), total: z.string(), count: z.number() })),
    }),
  ),
});

export const summarizeExpensesTool: ToolDefinition<typeof SummaryInput, typeof SummaryOut> = {
  name: 'expenses.summary',
  description:
    'Totals for a period (default this_month): overall, by category (with % share) and by day, per currency. Use for "how much did I spend…".',
  input: SummaryInput,
  output: SummaryOut,
  risk: 'read',
  permission: 'expenses:read',
  approval: 'auto',
  sideEffect: 'none',
  idempotent: true,
  handler: async (range, ctx) => ctx.services.expenses.summary(ctx.userId, range),
};

export const expenseTools: AnyTool[] = [
  addExpenseTool,
  updateExpenseTool,
  deleteExpenseTool,
  listExpensesTool,
  searchExpensesTool,
  summarizeExpensesTool,
];
