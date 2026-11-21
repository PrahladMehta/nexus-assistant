import { DateTime } from 'luxon';

/** Inclusive local-date range, YYYY-MM-DD. */
export interface DateRange {
  from: string;
  to: string;
}

export const PERIODS = [
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'this_year',
  'last_30_days',
] as const;
export type Period = (typeof PERIODS)[number];

/** Calendar periods in the user's time zone (weeks start on Monday). */
export function periodRange(period: Period, now: Date, timezone: string): DateRange {
  const t = DateTime.fromJSDate(now, { zone: timezone }).startOf('day');
  const range = (from: DateTime, to: DateTime): DateRange => ({
    from: from.toISODate()!,
    to: to.toISODate()!,
  });
  switch (period) {
    case 'today':
      return range(t, t);
    case 'yesterday':
      return range(t.minus({ days: 1 }), t.minus({ days: 1 }));
    case 'this_week':
      return range(t.startOf('week'), t.endOf('week'));
    case 'last_week': {
      const w = t.minus({ weeks: 1 });
      return range(w.startOf('week'), w.endOf('week'));
    }
    case 'this_month':
      return range(t.startOf('month'), t.endOf('month'));
    case 'last_month': {
      const m = t.minus({ months: 1 });
      return range(m.startOf('month'), m.endOf('month'));
    }
    case 'this_year':
      return range(t.startOf('year'), t.endOf('year'));
    case 'last_30_days':
      return range(t.minus({ days: 29 }), t);
  }
}

/** The user's local calendar date for an instant. */
export function localDate(instant: Date, timezone: string): string {
  return DateTime.fromJSDate(instant, { zone: timezone }).toISODate()!;
}

/** A date with no time is taken as local noon — far from midnight and DST transitions. */
export function localNoon(isoDate: string, timezone: string): Date {
  return DateTime.fromISO(isoDate, { zone: timezone }).set({ hour: 12 }).toJSDate();
}

export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value: string): boolean {
  return ISO_DATE.test(value) && DateTime.fromISO(value).isValid;
}
