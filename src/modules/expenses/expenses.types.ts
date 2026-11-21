import type { ExpenseCategoryRow, ExpenseRow } from './expenses.schema.js';

export interface ExpenseCategory {
  id: string;
  slug: string;
  name: string;
  builtIn: boolean;
}

export interface Expense {
  id: string;
  /** Decimal string with 2 places, e.g. "450.00" — never a float. */
  amount: string;
  currency: string;
  category: { slug: string; name: string };
  description: string;
  merchant: string | null;
  paymentMethod: string | null;
  notes: string | null;
  tags: string[];
  spentAt: string;
  /** Local date in the user's time zone. */
  spentOn: string;
  source: ExpenseRow['source'];
  createdAt: string;
  updatedAt: string;
}

export interface CurrencySummary {
  currency: string;
  total: string;
  count: number;
  byCategory: { slug: string; name: string; total: string; count: number; sharePercent: number }[];
  byDay: { date: string; total: string; count: number }[];
}

export interface ExpenseSummary {
  from: string;
  to: string;
  /** One entry per currency — amounts in different currencies are never added together. */
  currencies: CurrencySummary[];
}

export function toCategory(row: ExpenseCategoryRow): ExpenseCategory {
  return { id: row.id, slug: row.slug, name: row.name, builtIn: row.userId === null };
}

export function toExpense(
  row: ExpenseRow,
  category: Pick<ExpenseCategoryRow, 'slug' | 'name'>,
): Expense {
  return {
    id: row.id,
    amount: row.amount.includes('.') ? row.amount : `${row.amount}.00`,
    currency: row.currency,
    category: { slug: category.slug, name: category.name },
    description: row.description,
    merchant: row.merchant,
    paymentMethod: row.paymentMethod,
    notes: row.notes,
    tags: row.tags,
    spentAt: row.spentAt.toISOString(),
    spentOn: row.spentOn,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
