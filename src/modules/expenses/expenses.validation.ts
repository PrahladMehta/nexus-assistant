import { z } from 'zod';
import { PaginationQuery } from '../../core/http/pagination.js';
import { PERIODS, isValidIsoDate } from '../../core/time/periods.js';
import { CurrencyCode } from '../settings/settings.validation.js';

/** Amount as a decimal string ("450.50") or number; precision is checked per currency in the service. */
export const Amount = z
  .union([z.string().trim().min(1).max(20), z.number().positive().finite()])
  .describe('Positive amount, e.g. 450 or "450.50"');

export const IsoDate = z.string().refine(isValidIsoDate, 'Must be a date in YYYY-MM-DD format');
const OffsetDateTime = z.iso.datetime({ offset: true }).describe('ISO 8601 date-time with offset');

const Text = (max: number) => z.string().trim().min(1).max(max);
const Tags = z.array(z.string().trim().toLowerCase().min(1).max(40)).max(10);
export const CategoryRef = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .describe('Category slug or name, e.g. "food", "groceries", "transport"');

const ExpenseFields = {
  amount: Amount,
  currency: CurrencyCode.optional().describe("ISO 4217 code; defaults to the user's currency"),
  category: CategoryRef.optional().describe('Defaults to "other"'),
  description: Text(300),
  merchant: Text(120).optional(),
  paymentMethod: Text(60).optional(),
  notes: Text(1000).optional(),
  tags: Tags.optional(),
  spentAt: OffsetDateTime.optional(),
  date: IsoDate.optional().describe('Local date if the exact time is unknown; defaults to now'),
};

export const CreateExpenseBody = z
  .strictObject(ExpenseFields)
  .refine((b) => !(b.spentAt && b.date), 'Give either spentAt or date, not both');
export type CreateExpenseBody = z.infer<typeof CreateExpenseBody>;

export const UpdateExpenseBody = z
  .strictObject({
    amount: Amount.optional(),
    currency: CurrencyCode.optional(),
    category: CategoryRef.optional(),
    description: Text(300).optional(),
    merchant: Text(120).nullable().optional(),
    paymentMethod: Text(60).nullable().optional(),
    notes: Text(1000).nullable().optional(),
    tags: Tags.optional(),
    spentAt: OffsetDateTime.optional(),
    date: IsoDate.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field to update')
  .refine((b) => !(b.spentAt && b.date), 'Give either spentAt or date, not both');
export type UpdateExpenseBody = z.infer<typeof UpdateExpenseBody>;

const RangeFields = {
  from: IsoDate.optional().describe('Inclusive local start date'),
  to: IsoDate.optional().describe('Inclusive local end date'),
  period: z
    .enum(PERIODS)
    .optional()
    .describe('Calendar period in the user time zone (instead of from/to)'),
};

const refineRange = <T extends { from?: string; to?: string; period?: string }>(b: T) =>
  !(b.period && (b.from || b.to)) && !(b.from && b.to && b.from > b.to);
const RANGE_MESSAGE = 'Use either period or from/to, with from on or before to';

const decimalFilter = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, 'Must be a decimal amount')
  .optional();

export const ListExpensesQuery = PaginationQuery.extend({
  ...RangeFields,
  category: CategoryRef.optional(),
  q: z.string().trim().min(2).max(100).optional(),
  currency: CurrencyCode.optional(),
  minAmount: decimalFilter,
  maxAmount: decimalFilter,
}).refine(refineRange, RANGE_MESSAGE);
export type ListExpensesQuery = z.infer<typeof ListExpensesQuery>;

export const SummaryQuery = z.object(RangeFields).refine(refineRange, RANGE_MESSAGE);
export type SummaryQuery = z.infer<typeof SummaryQuery>;

export const CreateCategoryBody = z.strictObject({ name: Text(60) });

export const ExpenseIdParams = z.object({ id: z.uuid() });
