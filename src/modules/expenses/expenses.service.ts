import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { ConflictError, NotFoundError, ValidationError } from '../../core/errors/app-error.js';
import { buildPage, decodeCursor } from '../../core/http/pagination.js';
import {
  MoneyError,
  fromMinorUnits,
  numericToMinor,
  percentOf,
  toMinorUnits,
} from '../../core/money.js';
import {
  localDate,
  localNoon,
  periodRange,
  type DateRange,
  type Period,
} from '../../core/time/periods.js';
import { AuditService } from '../audit/audit.service.js';
import type { SettingsService } from '../settings/settings.service.js';
import type { UserSettings } from '../settings/settings.types.js';
import { ExpensesRepository, type ExpenseFilter } from './expenses.repository.js';
import {
  toCategory,
  toExpense,
  type CurrencySummary,
  type Expense,
  type ExpenseCategory,
  type ExpenseSummary,
} from './expenses.types.js';
import type {
  CreateExpenseBody,
  ListExpensesQuery,
  SummaryQuery,
  UpdateExpenseBody,
} from './expenses.validation.js';

export type ExpenseActor = { type: 'user' } | { type: 'agent'; runId: string };

const MAX_FUTURE_MS = 24 * 3600_000;

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export class ExpensesService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly settings: SettingsService,
  ) {}

  // ── categories ──────────────────────────────────────────────────
  async categories(userId: string): Promise<ExpenseCategory[]> {
    return (await new ExpensesRepository(this.db).categoriesFor(userId)).map(toCategory);
  }

  async createCategory(userId: string, name: string): Promise<ExpenseCategory> {
    const slug = slugify(name);
    if (!slug) throw new ValidationError('Category name needs letters or digits');
    const existing = (await this.categories(userId)).find((c) => c.slug === slug);
    if (existing) throw new ConflictError(`Category "${existing.name}" already exists`);
    const row = await new ExpensesRepository(this.db).createCategory(userId, slug, name.trim());
    if (!row) throw new ConflictError('Category already exists');
    return toCategory(row);
  }

  /** Matches a slug or a name (case-insensitive) among built-in and the user's categories. */
  async resolveCategory(userId: string, ref: string | undefined): Promise<ExpenseCategory> {
    const all = await this.categories(userId);
    const wanted = ref ? slugify(ref) : 'other';
    const match =
      all.find((c) => c.slug === wanted && !c.builtIn) ??
      all.find((c) => c.slug === wanted) ??
      all.find((c) => c.name.toLowerCase() === ref?.trim().toLowerCase());
    if (!match) {
      throw new ValidationError(`Unknown category "${ref}"`, [
        { path: 'category', message: `Use one of: ${all.map((c) => c.slug).join(', ')}` },
      ]);
    }
    return match;
  }

  // ── expenses ────────────────────────────────────────────────────
  async create(
    userId: string,
    body: CreateExpenseBody,
    opts: { source: 'api' | 'agent'; idempotencyKey?: string | null; agentRunId?: string },
  ): Promise<{ expense: Expense; created: boolean }> {
    const repo = new ExpensesRepository(this.db);
    if (opts.idempotencyKey) {
      const existing = await repo.findByIdempotencyKey(userId, opts.idempotencyKey);
      if (existing)
        return { expense: toExpense(existing.expense, existing.category), created: false };
    }
    const settings = await this.settings.get(userId);
    const currency = body.currency ?? settings.defaultCurrency;
    const amount = this.amount(body.amount, currency, 'amount');
    const category = await this.resolveCategory(userId, body.category);
    const when = this.when(body, settings);
    const now = this.clock.now();

    const row = await repo.insert({
      userId,
      categoryId: category.id,
      amount,
      currency,
      description: body.description,
      merchant: body.merchant ?? null,
      paymentMethod: body.paymentMethod ?? null,
      notes: body.notes ?? null,
      tags: body.tags ?? [],
      spentAt: when.spentAt,
      spentOn: when.spentOn,
      source: opts.source,
      agentRunId: opts.agentRunId ?? null,
      idempotencyKey: opts.idempotencyKey ?? null,
      createdAt: now,
      updatedAt: now,
    });
    if (!row) {
      // Lost a race with a concurrent request using the same idempotency key.
      const existing = await repo.findByIdempotencyKey(userId, opts.idempotencyKey ?? '');
      if (!existing) throw new ConflictError('Could not create the expense');
      return { expense: toExpense(existing.expense, existing.category), created: false };
    }
    return { expense: toExpense(row, category), created: true };
  }

  async get(userId: string, id: string): Promise<Expense> {
    const found = await new ExpensesRepository(this.db).findById(userId, id);
    if (!found) throw new NotFoundError('Expense');
    return toExpense(found.expense, found.category);
  }

  async list(
    userId: string,
    query: ListExpensesQuery,
  ): Promise<{ items: Expense[]; nextCursor: string | null; range: DateRange | null }> {
    const settings = await this.settings.get(userId);
    const range = query.period || query.from || query.to ? this.range(query, settings) : null;
    const filter: ExpenseFilter = {
      ...(range ?? {}),
      q: query.q,
      currency: query.currency,
      minAmount: query.minAmount,
      maxAmount: query.maxAmount,
      categoryId: query.category
        ? (await this.resolveCategory(userId, query.category)).id
        : undefined,
    };
    const rows = await new ExpensesRepository(this.db).list(userId, filter, {
      limit: query.limit,
      cursor: decodeCursor(query.cursor),
    });
    const page = buildPage(rows, query.limit, (r) => ({
      sortKey: r.expense.spentAt.toISOString(),
      id: r.expense.id,
    }));
    return {
      items: page.items.map((r) => toExpense(r.expense, r.category)),
      nextCursor: page.nextCursor,
      range,
    };
  }

  async update(
    userId: string,
    id: string,
    body: UpdateExpenseBody,
    ctx: RequestContext,
    actor: ExpenseActor,
  ): Promise<Expense> {
    const repo = new ExpensesRepository(this.db);
    const existing = await repo.findById(userId, id);
    if (!existing) throw new NotFoundError('Expense');
    const settings = await this.settings.get(userId);
    const before = toExpense(existing.expense, existing.category);

    const currency = body.currency ?? existing.expense.currency;
    const patch: Parameters<ExpensesRepository['update']>[2] = { updatedAt: this.clock.now() };
    if (body.amount !== undefined || body.currency !== undefined) {
      patch.amount = this.amount(
        body.amount ?? existing.expense.amount,
        currency,
        body.amount !== undefined ? 'amount' : 'currency',
      );
      patch.currency = currency;
    }
    let category = existing.category;
    if (body.category !== undefined) {
      const c = await this.resolveCategory(userId, body.category);
      patch.categoryId = c.id;
      category = c;
    }
    for (const key of ['description', 'merchant', 'paymentMethod', 'notes', 'tags'] as const) {
      if (body[key] !== undefined) (patch as Record<string, unknown>)[key] = body[key];
    }
    if (body.spentAt || body.date) Object.assign(patch, this.when(body, settings));

    return this.db.transaction(async (tx) => {
      const row = await new ExpensesRepository(tx).update(userId, id, patch);
      if (!row) throw new NotFoundError('Expense');
      const after = toExpense(row, category);
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const key of Object.keys(after) as (keyof Expense)[]) {
        if (key === 'updatedAt') continue;
        if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
          changes[key] = { from: before[key], to: after[key] };
      }
      await new AuditService(tx).record(
        {
          userId,
          actorType: actor.type,
          actorId: actor.type === 'agent' ? actor.runId : userId,
          action: 'expense.updated',
          resourceType: 'expense',
          resourceId: id,
          runId: actor.type === 'agent' ? actor.runId : undefined,
          metadata: { changes },
        },
        ctx,
      );
      return after;
    });
  }

  /** Soft delete with an audit record (amount, description) so it can be traced and restored. */
  async remove(
    userId: string,
    id: string,
    ctx: RequestContext,
    actor: ExpenseActor,
  ): Promise<Expense> {
    return this.db.transaction(async (tx) => {
      const repo = new ExpensesRepository(tx);
      const existing = await repo.findById(userId, id);
      if (!existing) throw new NotFoundError('Expense');
      await repo.softDelete(userId, id, this.clock.now());
      const deleted = toExpense(existing.expense, existing.category);
      await new AuditService(tx).record(
        {
          userId,
          actorType: actor.type,
          actorId: actor.type === 'agent' ? actor.runId : userId,
          action: 'expense.deleted',
          resourceType: 'expense',
          resourceId: id,
          runId: actor.type === 'agent' ? actor.runId : undefined,
          metadata: {
            amount: deleted.amount,
            currency: deleted.currency,
            description: deleted.description,
            spentOn: deleted.spentOn,
          },
        },
        ctx,
      );
      return deleted;
    });
  }

  async summary(userId: string, query: SummaryQuery): Promise<ExpenseSummary> {
    const settings = await this.settings.get(userId);
    const range = this.range(query, settings);
    const repo = new ExpensesRepository(this.db);
    const [byCategory, byDay] = await Promise.all([
      repo.totalsByCategory(userId, range),
      repo.totalsByDay(userId, range),
    ]);

    const currencies = new Map<
      string,
      { total: bigint; count: number; cats: typeof byCategory; days: typeof byDay }
    >();
    for (const row of byCategory) {
      const c = currencies.get(row.currency) ?? { total: 0n, count: 0, cats: [], days: [] };
      c.total += numericToMinor(row.total);
      c.count += row.count;
      c.cats.push(row);
      currencies.set(row.currency, c);
    }
    for (const row of byDay) currencies.get(row.currency)?.days.push(row);

    const out: CurrencySummary[] = [...currencies.entries()]
      .map(([currency, c]) => ({
        currency,
        total: fromMinorUnits(c.total),
        count: c.count,
        byCategory: c.cats
          .map((r) => ({
            slug: r.slug,
            name: r.name,
            total: fromMinorUnits(numericToMinor(r.total)),
            count: r.count,
            sharePercent: percentOf(numericToMinor(r.total), c.total),
          }))
          .sort((a, b) => Number(numericToMinor(b.total) - numericToMinor(a.total))),
        byDay: c.days.map((d) => ({
          date: d.date,
          total: fromMinorUnits(numericToMinor(d.total)),
          count: d.count,
        })),
      }))
      // The user's default currency first, then by total.
      .sort((a, b) =>
        a.currency === settings.defaultCurrency
          ? -1
          : b.currency === settings.defaultCurrency
            ? 1
            : b.count - a.count,
      );
    return { ...range, currencies: out };
  }

  /** Batches for CSV export, oldest-safe keyset pagination (bounded memory). */
  async *exportBatches(
    userId: string,
    query: SummaryQuery,
    batchSize = 500,
  ): AsyncGenerator<Expense[]> {
    const settings = await this.settings.get(userId);
    const range = this.range(query, settings);
    const repo = new ExpensesRepository(this.db);
    let cursor = null as { sortKey: string; id: string } | null;
    for (;;) {
      const rows = await repo.list(userId, range, { limit: batchSize, cursor });
      const page = buildPage(rows, batchSize, (r) => ({
        sortKey: r.expense.spentAt.toISOString(),
        id: r.expense.id,
      }));
      if (page.items.length) yield page.items.map((r) => toExpense(r.expense, r.category));
      if (!page.nextCursor) return;
      const last = page.items.at(-1)!;
      cursor = { sortKey: last.expense.spentAt.toISOString(), id: last.expense.id };
    }
  }

  range(query: { from?: string; to?: string; period?: Period }, settings: UserSettings): DateRange {
    const now = this.clock.now();
    if (query.period) return periodRange(query.period, now, settings.timezone);
    if (!query.from && !query.to) return periodRange('this_month', now, settings.timezone);
    return {
      from: query.from ?? '1970-01-01',
      to: query.to ?? localDate(now, settings.timezone),
    };
  }

  // ── helpers ────────────────────────────────────────────────────
  private amount(input: string | number, currency: string, field: string): string {
    try {
      return fromMinorUnits(toMinorUnits(input, currency));
    } catch (err) {
      if (err instanceof MoneyError)
        throw new ValidationError(err.message, [{ path: field, message: err.message }]);
      throw err;
    }
  }

  private when(
    body: { spentAt?: string; date?: string },
    settings: UserSettings,
  ): { spentAt: Date; spentOn: string } {
    const now = this.clock.now();
    let spentAt: Date;
    let spentOn: string;
    if (body.spentAt) {
      spentAt = new Date(body.spentAt);
      spentOn = localDate(spentAt, settings.timezone);
    } else if (body.date) {
      spentAt = localNoon(body.date, settings.timezone);
      spentOn = body.date;
    } else {
      spentAt = now;
      spentOn = localDate(now, settings.timezone);
    }
    if (spentAt.getTime() > now.getTime() + MAX_FUTURE_MS) {
      throw new ValidationError('Expenses cannot be dated in the future', [
        { path: 'spentAt', message: 'In the future' },
      ]);
    }
    return { spentAt, spentOn };
  }
}
