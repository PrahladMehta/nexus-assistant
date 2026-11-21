import { and, desc, eq, gte, ilike, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import type { Cursor } from '../../core/http/pagination.js';
import {
  expenseCategories,
  expenses,
  type ExpenseCategoryRow,
  type ExpenseRow,
} from './expenses.schema.js';

export interface ExpenseFilter {
  from?: string;
  to?: string;
  categoryId?: string;
  q?: string;
  currency?: string;
  minAmount?: string;
  maxAmount?: string;
}

export type ExpenseWithCategory = {
  expense: ExpenseRow;
  category: Pick<ExpenseCategoryRow, 'slug' | 'name'>;
};

/** Same expression as the trigram index in migration 0006. */
const SEARCH_TEXT = sql`(coalesce(${expenses.description}, '') || ' ' || coalesce(${expenses.merchant}, '') || ' ' || coalesce(${expenses.notes}, ''))`;

export class ExpensesRepository {
  constructor(private readonly db: DbExecutor) {}

  // ── categories ──────────────────────────────────────────────────
  async categoriesFor(userId: string): Promise<ExpenseCategoryRow[]> {
    return this.db
      .select()
      .from(expenseCategories)
      .where(or(isNull(expenseCategories.userId), eq(expenseCategories.userId, userId)))
      .orderBy(expenseCategories.name);
  }

  async createCategory(
    userId: string,
    slug: string,
    name: string,
  ): Promise<ExpenseCategoryRow | undefined> {
    const [row] = await this.db
      .insert(expenseCategories)
      .values({ userId, slug, name })
      .onConflictDoNothing()
      .returning();
    return row;
  }

  // ── expenses ────────────────────────────────────────────────────
  private scoped(userId: string, ...extra: (SQL | undefined)[]) {
    return and(eq(expenses.userId, userId), isNull(expenses.deletedAt), ...extra);
  }

  private filters(f: ExpenseFilter): (SQL | undefined)[] {
    const escaped = f.q?.replace(/[\\%_]/g, (c) => `\\${c}`);
    return [
      f.from ? gte(expenses.spentOn, f.from) : undefined,
      f.to ? lte(expenses.spentOn, f.to) : undefined,
      f.categoryId ? eq(expenses.categoryId, f.categoryId) : undefined,
      f.currency ? eq(expenses.currency, f.currency) : undefined,
      f.minAmount ? gte(expenses.amount, f.minAmount) : undefined,
      f.maxAmount ? lte(expenses.amount, f.maxAmount) : undefined,
      escaped ? ilike(SEARCH_TEXT, `%${escaped}%`) : undefined,
    ];
  }

  async insert(data: typeof expenses.$inferInsert): Promise<ExpenseRow | undefined> {
    const [row] = await this.db.insert(expenses).values(data).onConflictDoNothing().returning();
    return row;
  }

  async findByIdempotencyKey(
    userId: string,
    key: string,
  ): Promise<ExpenseWithCategory | undefined> {
    return this.findOne(and(eq(expenses.userId, userId), eq(expenses.idempotencyKey, key))!);
  }

  async findById(userId: string, id: string): Promise<ExpenseWithCategory | undefined> {
    return this.findOne(this.scoped(userId, eq(expenses.id, id))!);
  }

  private async findOne(where: SQL): Promise<ExpenseWithCategory | undefined> {
    const [row] = await this.db
      .select({
        expense: expenses,
        category: { slug: expenseCategories.slug, name: expenseCategories.name },
      })
      .from(expenses)
      .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
      .where(where)
      .limit(1);
    return row;
  }

  /** Newest first; keyset on (spent_at, id). Fetches limit+1 rows. */
  async list(
    userId: string,
    filter: ExpenseFilter,
    page: { limit: number; cursor: Cursor | null },
  ): Promise<ExpenseWithCategory[]> {
    const cursor = page.cursor
      ? or(
          lt(expenses.spentAt, new Date(page.cursor.sortKey)),
          and(eq(expenses.spentAt, new Date(page.cursor.sortKey)), lt(expenses.id, page.cursor.id)),
        )
      : undefined;
    return this.db
      .select({
        expense: expenses,
        category: { slug: expenseCategories.slug, name: expenseCategories.name },
      })
      .from(expenses)
      .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
      .where(this.scoped(userId, ...this.filters(filter), cursor))
      .orderBy(desc(expenses.spentAt), desc(expenses.id))
      .limit(page.limit + 1);
  }

  async update(
    userId: string,
    id: string,
    patch: Partial<typeof expenses.$inferInsert>,
  ): Promise<ExpenseRow | undefined> {
    const [row] = await this.db
      .update(expenses)
      .set(patch)
      .where(this.scoped(userId, eq(expenses.id, id)))
      .returning();
    return row;
  }

  async softDelete(userId: string, id: string, now: Date): Promise<ExpenseRow | undefined> {
    const [row] = await this.db
      .update(expenses)
      .set({ deletedAt: now, updatedAt: now })
      .where(this.scoped(userId, eq(expenses.id, id)))
      .returning();
    return row;
  }

  /** Totals per currency and category; SUM over NUMERIC is exact. */
  async totalsByCategory(userId: string, filter: ExpenseFilter) {
    return this.db
      .select({
        currency: expenses.currency,
        slug: expenseCategories.slug,
        name: expenseCategories.name,
        total: sql<string>`sum(${expenses.amount})::text`,
        count: sql<number>`count(*)::int`,
      })
      .from(expenses)
      .innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
      .where(this.scoped(userId, ...this.filters(filter)))
      .groupBy(expenses.currency, expenseCategories.slug, expenseCategories.name);
  }

  async totalsByDay(userId: string, filter: ExpenseFilter) {
    return this.db
      .select({
        currency: expenses.currency,
        date: expenses.spentOn,
        total: sql<string>`sum(${expenses.amount})::text`,
        count: sql<number>`count(*)::int`,
      })
      .from(expenses)
      .where(this.scoped(userId, ...this.filters(filter)))
      .groupBy(expenses.currency, expenses.spentOn)
      .orderBy(expenses.spentOn);
  }
}
