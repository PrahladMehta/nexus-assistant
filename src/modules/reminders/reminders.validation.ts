import { z } from 'zod';
import { PaginationQuery } from '../../core/http/pagination.js';
import { PERIODS } from '../../core/time/periods.js';
import { IsoDate } from '../expenses/expenses.validation.js';

export const RecurrenceSchema = z
  .object({
    freq: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
    interval: z.number().int().min(1).max(365).default(1),
    byWeekday: z
      .array(z.number().int().min(1).max(7))
      .min(1)
      .max(7)
      .optional()
      .describe('Weekly only: ISO weekdays, 1 = Monday … 7 = Sunday'),
    until: IsoDate.optional().describe('Last local date (inclusive)'),
    count: z.number().int().min(1).max(1000).optional().describe('Total number of occurrences'),
  })
  .refine(
    (r) => r.freq === 'weekly' || !r.byWeekday,
    'byWeekday is only valid for weekly reminders',
  );

export const DueAt = z.iso
  .datetime({ offset: true })
  .describe('When to remind, ISO 8601 with offset, e.g. 2026-02-14T18:00:00+05:30');

/** in_app = Reminders conversation; email = to the user's own Gmail address (needs Google). */
export const ReminderChannel = z.enum(['in_app', 'email']);

export const CreateReminderBody = z.strictObject({
  title: z.string().trim().min(1).max(200),
  notes: z.string().trim().min(1).max(2000).optional(),
  dueAt: DueAt,
  recurrence: RecurrenceSchema.optional(),
  channels: z.array(ReminderChannel).min(1).max(3).optional(),
});
export type CreateReminderBody = z.infer<typeof CreateReminderBody>;

export const UpdateReminderBody = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    notes: z.string().trim().min(1).max(2000).nullable().optional(),
    dueAt: DueAt.optional(),
    recurrence: RecurrenceSchema.nullable().optional(),
    channels: z.array(ReminderChannel).min(1).max(3).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field to update');
export type UpdateReminderBody = z.infer<typeof UpdateReminderBody>;

export const ListRemindersQuery = PaginationQuery.extend({
  status: z.enum(['scheduled', 'delivered', 'completed', 'cancelled', 'all']).default('scheduled'),
  period: z.enum(PERIODS).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
}).refine((q) => !(q.period && (q.from || q.to)), 'Use either period or from/to');
export type ListRemindersQuery = z.infer<typeof ListRemindersQuery>;

export const ReminderIdParams = z.object({ id: z.uuid() });
