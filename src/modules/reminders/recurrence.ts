import { DateTime } from 'luxon';
import type { Recurrence } from './reminders.schema.js';

const MAX_SCAN = 5_000;

/**
 * Yields occurrences of a series in order, starting with the anchor itself. Each one is
 * computed from the anchor (not from the previous occurrence), in the reminder's zone:
 * - daily/weekly keep the same wall-clock time across DST changes;
 * - monthly/yearly clamp to the month end without drifting (Jan 31 → Feb 28 → Mar 31).
 */
export function* occurrences(rule: Recurrence, anchor: Date, timezone: string): Generator<Date> {
  const start = DateTime.fromJSDate(anchor, { zone: timezone });
  const interval = Math.max(1, rule.interval);
  const until = rule.until ? DateTime.fromISO(rule.until, { zone: timezone }).endOf('day') : null;
  let emitted = 0;
  const emit = function* (dt: DateTime): Generator<Date, boolean> {
    if (until && dt > until) return false;
    if (rule.count !== undefined && emitted >= rule.count) return false;
    emitted += 1;
    yield dt.toJSDate();
    return true;
  };

  if (rule.freq === 'weekly') {
    const days = [...new Set(rule.byWeekday?.length ? rule.byWeekday : [start.weekday])].sort(
      (a, b) => a - b,
    );
    const time = { hour: start.hour, minute: start.minute, second: start.second, millisecond: 0 };
    for (let week = 0; week < MAX_SCAN; week += 1) {
      const weekStart = start.startOf('week').plus({ weeks: week * interval });
      for (const day of days) {
        const candidate = weekStart.plus({ days: day - 1 }).set(time);
        if (candidate < start) continue;
        if (!(yield* emit(candidate))) return;
      }
    }
    return;
  }

  const unit = rule.freq === 'daily' ? 'days' : rule.freq === 'monthly' ? 'months' : 'years';
  for (let k = 0; k < MAX_SCAN; k += 1) {
    if (!(yield* emit(start.plus({ [unit]: k * interval })))) return;
  }
}

/**
 * The first occurrence strictly after `after`, or null when the series has ended.
 * Missed occurrences (e.g. after downtime) are skipped rather than delivered in a burst.
 */
export function nextOccurrence(
  rule: Recurrence,
  anchor: Date,
  timezone: string,
  after: Date,
): Date | null {
  for (const occ of occurrences(rule, anchor, timezone)) {
    if (occ.getTime() > after.getTime()) return occ;
  }
  return null;
}

/** Human description, e.g. "every 2 weeks on Mon, Thu until 2026-06-30". */
export function describeRecurrence(rule: Recurrence): string {
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[rule.freq];
  let text = rule.interval > 1 ? `every ${rule.interval} ${unit}s` : `every ${unit}`;
  if (rule.freq === 'weekly' && rule.byWeekday?.length) {
    const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    text += ` on ${[...rule.byWeekday]
      .sort()
      .map((d) => names[d - 1])
      .join(', ')}`;
  }
  if (rule.until) text += ` until ${rule.until}`;
  if (rule.count) text += ` (${rule.count} times)`;
  return text;
}
