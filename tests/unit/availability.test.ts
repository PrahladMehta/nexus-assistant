import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { freeSlots, mergeIntervals } from '../../src/modules/calendar/availability.js';
import { CalendarService, clientEventId } from '../../src/modules/calendar/calendar.service.js';

const d = (iso: string) => new Date(iso);
const local = (date: Date, tz: string) =>
  DateTime.fromJSDate(date, { zone: tz }).toFormat('ccc HH:mm');

describe('availability', () => {
  it('merges overlapping and touching busy intervals', () => {
    expect(
      mergeIntervals([
        { start: d('2026-02-10T10:00:00Z'), end: d('2026-02-10T11:00:00Z') },
        { start: d('2026-02-10T10:30:00Z'), end: d('2026-02-10T12:00:00Z') },
        { start: d('2026-02-10T12:00:00Z'), end: d('2026-02-10T12:30:00Z') },
        { start: d('2026-02-10T15:00:00Z'), end: d('2026-02-10T14:00:00Z') }, // invalid, dropped
      ]),
    ).toEqual([{ start: d('2026-02-10T10:00:00Z'), end: d('2026-02-10T12:30:00Z') }]);
  });

  it('finds free slots within working hours in the user zone, skipping weekends', () => {
    const tz = 'Asia/Kolkata';
    const slots = freeSlots({
      // Fri 13 Feb 00:00 IST → Mon 16 Feb 23:59 IST
      from: d('2026-02-12T18:30:00Z'),
      to: d('2026-02-16T18:29:00Z'),
      busy: [
        { start: d('2026-02-13T04:30:00Z'), end: d('2026-02-13T06:30:00Z') }, // Fri 10:00–12:00 IST
        { start: d('2026-02-16T03:30:00Z'), end: d('2026-02-16T12:30:00Z') }, // Mon 09:00–18:00 (all day busy)
      ],
      timezone: tz,
      minMinutes: 60,
      workStart: '09:00',
      workEnd: '18:00',
      includeWeekends: false,
    });
    expect(slots.map((s) => `${local(s.start, tz)}–${local(s.end, tz)}`)).toEqual([
      'Fri 09:00–Fri 10:00',
      'Fri 12:00–Fri 18:00',
    ]);
  });

  it('respects the minimum duration and the requested window', () => {
    const slots = freeSlots({
      from: d('2026-02-10T09:30:00Z'),
      to: d('2026-02-10T11:00:00Z'),
      busy: [{ start: d('2026-02-10T09:45:00Z'), end: d('2026-02-10T10:40:00Z') }], // leaves 15 + 20 min
      timezone: 'UTC',
      minMinutes: 20,
      workStart: '09:00',
      workEnd: '18:00',
      includeWeekends: true,
    });
    expect(slots).toEqual([{ start: d('2026-02-10T10:40:00Z'), end: d('2026-02-10T11:00:00Z') }]);
  });

  it('handles DST days by computing working hours per local day', () => {
    const tz = 'America/New_York';
    const slots = freeSlots({
      from: d('2026-03-06T05:00:00Z'), // Fri
      to: d('2026-03-10T04:00:00Z'), // Mon end
      busy: [],
      timezone: tz,
      minMinutes: 60,
      workStart: '09:00',
      workEnd: '17:00',
      includeWeekends: false,
    });
    expect(slots.map((s) => s.start.toISOString())).toEqual([
      '2026-03-06T14:00:00.000Z',
      '2026-03-09T13:00:00.000Z',
    ]);
  });
});

describe('calendar time conversion', () => {
  const svc = new CalendarService({} as never);

  it('converts all-day dates to Google’s exclusive end date and back', () => {
    expect(svc.toGoogleTimes({ start: '2026-02-14' }, 'Asia/Kolkata')).toEqual({
      start: { date: '2026-02-14' },
      end: { date: '2026-02-15' },
    });
    expect(svc.toGoogleTimes({ start: '2026-02-14', end: '2026-02-16' }, 'UTC').end).toEqual({
      date: '2026-02-17',
    });
    const ev = svc.toEvent(
      { id: 'x', summary: 'Trip', start: { date: '2026-02-14' }, end: { date: '2026-02-17' } },
      'UTC',
    );
    expect(ev).toMatchObject({
      allDay: true,
      start: '2026-02-14',
      end: '2026-02-16',
      when: 'Sat 14 Feb – Mon 16 Feb 2026 (all day)',
    });
  });

  it('keeps offsets, applies default duration and validates times', () => {
    expect(svc.toGoogleTimes({ start: '2026-02-14T18:00:00+05:30' }, 'Asia/Kolkata')).toEqual({
      start: { dateTime: '2026-02-14T18:00:00.000+05:30', timeZone: 'Asia/Kolkata' },
      end: { dateTime: '2026-02-14T19:00:00.000+05:30', timeZone: 'Asia/Kolkata' },
    });
    expect(() => svc.toGoogleTimes({ start: '2026-02-14T18:00:00' }, 'UTC')).toThrow(/offset/);
    expect(() =>
      svc.toGoogleTimes({ start: '2026-02-14T18:00:00Z', end: '2026-02-14T17:00:00Z' }, 'UTC'),
    ).toThrow(/after start/);
    expect(() => svc.toGoogleTimes({ start: '2026-02-14', end: '2026-02-13' }, 'UTC')).toThrow(
      /before start/,
    );
  });

  it('derives valid, stable Google event ids', () => {
    const id = clientEventId('step-key');
    expect(id).toMatch(/^[0-9a-v]{5,1024}$/);
    expect(clientEventId('step-key')).toBe(id);
  });
});
