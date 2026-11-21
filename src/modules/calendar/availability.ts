import { DateTime } from 'luxon';

export interface Interval {
  start: Date;
  end: Date;
}

/** Sorted, non-overlapping union of intervals. */
export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = [...intervals]
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out.at(-1);
    if (last && i.start <= last.end) {
      if (i.end > last.end) last.end = i.end;
    } else out.push({ start: new Date(i.start), end: new Date(i.end) });
  }
  return out;
}

/**
 * Free slots of at least `minMinutes` inside [from, to], limited to working hours in the
 * user's zone (computed per local day, so DST days are handled), minus busy time.
 */
export function freeSlots(input: {
  from: Date;
  to: Date;
  busy: Interval[];
  timezone: string;
  minMinutes: number;
  workStart: string; // HH:MM
  workEnd: string; // HH:MM
  includeWeekends: boolean;
}): Interval[] {
  const busy = mergeIntervals(input.busy);
  const [sh, sm] = input.workStart.split(':').map(Number) as [number, number];
  const [eh, em] = input.workEnd.split(':').map(Number) as [number, number];
  const slots: Interval[] = [];
  let day = DateTime.fromJSDate(input.from, { zone: input.timezone }).startOf('day');
  const lastDay = DateTime.fromJSDate(input.to, { zone: input.timezone }).startOf('day');
  for (let guard = 0; day <= lastDay && guard < 366; guard += 1, day = day.plus({ days: 1 })) {
    if (!input.includeWeekends && day.weekday >= 6) continue;
    const windowStart = new Date(
      Math.max(day.set({ hour: sh, minute: sm }).toMillis(), input.from.getTime()),
    );
    const windowEnd = new Date(
      Math.min(day.set({ hour: eh, minute: em }).toMillis(), input.to.getTime()),
    );
    let cursor = windowStart;
    for (const b of busy) {
      if (b.end <= cursor || b.start >= windowEnd) continue;
      if (b.start > cursor)
        slots.push({
          start: cursor,
          end: new Date(Math.min(b.start.getTime(), windowEnd.getTime())),
        });
      if (b.end > cursor) cursor = b.end;
    }
    if (cursor < windowEnd) slots.push({ start: cursor, end: windowEnd });
  }
  return slots.filter((s) => s.end.getTime() - s.start.getTime() >= input.minMinutes * 60_000);
}
