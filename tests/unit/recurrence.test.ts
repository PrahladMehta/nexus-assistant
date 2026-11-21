import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import {
  describeRecurrence,
  nextOccurrence,
  occurrences,
} from '../../src/modules/reminders/recurrence.js';
import type { Recurrence } from '../../src/modules/reminders/reminders.schema.js';

const take = (rule: Recurrence, anchor: string, tz: string, n: number) => {
  const out: string[] = [];
  for (const d of occurrences(rule, new Date(anchor), tz)) {
    out.push(DateTime.fromJSDate(d, { zone: tz }).toFormat("yyyy-MM-dd'T'HH:mmZZ"));
    if (out.length === n) break;
  }
  return out;
};

describe('recurrence', () => {
  it('daily keeps the local wall-clock time across a DST change', () => {
    // US DST starts 2026-03-08: 09:00 stays 09:00 local, the UTC offset changes.
    expect(
      take({ freq: 'daily', interval: 1 }, '2026-03-07T14:00:00Z', 'America/New_York', 3),
    ).toEqual(['2026-03-07T09:00-05:00', '2026-03-08T09:00-04:00', '2026-03-09T09:00-04:00']);
  });

  it('weekly on several weekdays, every 2 weeks', () => {
    // Anchor: Wed 2026-01-07 18:00 IST; Mon + Wed every other week.
    expect(
      take(
        { freq: 'weekly', interval: 2, byWeekday: [3, 1] },
        '2026-01-07T12:30:00Z',
        'Asia/Kolkata',
        4,
      ),
    ).toEqual([
      '2026-01-07T18:00+05:30',
      '2026-01-19T18:00+05:30',
      '2026-01-21T18:00+05:30',
      '2026-02-02T18:00+05:30',
    ]);
  });

  it('monthly clamps to month end without drifting', () => {
    expect(
      take({ freq: 'monthly', interval: 1 }, '2026-01-31T04:30:00Z', 'Asia/Kolkata', 4),
    ).toEqual([
      '2026-01-31T10:00+05:30',
      '2026-02-28T10:00+05:30',
      '2026-03-31T10:00+05:30',
      '2026-04-30T10:00+05:30',
    ]);
  });

  it('yearly on Feb 29 falls back to Feb 28 in common years', () => {
    expect(take({ freq: 'yearly', interval: 1 }, '2028-02-29T12:00:00Z', 'UTC', 3)).toEqual([
      '2028-02-29T12:00+00:00',
      '2029-02-28T12:00+00:00',
      '2030-02-28T12:00+00:00',
    ]);
  });

  it('honours count and until', () => {
    expect(
      take({ freq: 'daily', interval: 1, count: 2 }, '2026-01-01T09:00:00Z', 'UTC', 10),
    ).toHaveLength(2);
    expect(
      take({ freq: 'daily', interval: 1, until: '2026-01-03' }, '2026-01-01T09:00:00Z', 'UTC', 10),
    ).toEqual(['2026-01-01T09:00+00:00', '2026-01-02T09:00+00:00', '2026-01-03T09:00+00:00']);
  });

  it('nextOccurrence skips missed occurrences and ends with the series', () => {
    const rule: Recurrence = { freq: 'daily', interval: 1, count: 5 };
    const anchor = new Date('2026-01-01T09:00:00Z');
    expect(
      nextOccurrence(rule, anchor, 'UTC', new Date('2026-01-03T12:00:00Z'))?.toISOString(),
    ).toBe('2026-01-04T09:00:00.000Z');
    expect(nextOccurrence(rule, anchor, 'UTC', new Date('2026-01-05T09:00:00Z'))).toBeNull();
  });

  it('describes rules for humans', () => {
    expect(describeRecurrence({ freq: 'weekly', interval: 2, byWeekday: [4, 1] })).toBe(
      'every 2 weeks on Mon, Thu',
    );
    expect(describeRecurrence({ freq: 'daily', interval: 1, until: '2026-06-30' })).toBe(
      'every day until 2026-06-30',
    );
  });
});
