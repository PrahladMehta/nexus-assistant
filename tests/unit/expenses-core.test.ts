import { describe, expect, it } from 'vitest';
import {
  MoneyError,
  currencyDecimals,
  fromMinorUnits,
  numericToMinor,
  percentOf,
  toMinorUnits,
} from '../../src/core/money.js';
import { localDate, localNoon, periodRange } from '../../src/core/time/periods.js';
import { csvCell, csvRow } from '../../src/core/csv.js';
import { slugify } from '../../src/modules/expenses/expenses.service.js';

describe('money', () => {
  it.each([
    ['450', 'INR', 45000n],
    ['450.5', 'INR', 45050n],
    ['450.50', 'INR', 45050n],
    [450.5, 'INR', 45050n],
    [19.99, 'USD', 1999n],
    ['1,250.00', 'USD', 125000n],
    ['0.01', 'USD', 1n],
    ['1200', 'JPY', 120000n],
    ['1200.00', 'JPY', 120000n],
  ] as const)('parses %s %s exactly', (input, currency, minor) => {
    expect(toMinorUnits(input, currency)).toBe(minor);
  });

  it.each([
    ['0', 'INR', /greater than zero/],
    ['-5', 'INR', /valid positive amount/],
    ['abc', 'INR', /valid positive amount/],
    ['1.234', 'USD', /at most 2 decimal places/],
    ['1200.5', 'JPY', /at most 0 decimal places/],
    ['10', 'KWD', /not supported/],
    ['1000000000000', 'INR', /too large/],
  ] as const)('rejects %s %s', (input, currency, message) => {
    expect(() => toMinorUnits(input, currency)).toThrow(MoneyError);
    expect(() => toMinorUnits(input, currency)).toThrow(message);
  });

  it('never lets float artefacts reach storage', () => {
    // 0.1 + 0.2 = 0.30000000000000004 — rejected rather than silently rounded.
    expect(() => toMinorUnits(0.1 + 0.2, 'USD')).toThrow(/decimal places/);
    const sum = [toMinorUnits('0.10', 'USD'), toMinorUnits('0.20', 'USD')].reduce((a, b) => a + b);
    expect(fromMinorUnits(sum)).toBe('0.30');
  });

  it('round-trips NUMERIC strings and formats with two decimals', () => {
    expect(fromMinorUnits(45050n)).toBe('450.50');
    expect(fromMinorUnits(5n)).toBe('0.05');
    expect(numericToMinor('450.5')).toBe(45050n);
    expect(numericToMinor('12')).toBe(1200n);
    expect(numericToMinor('99999999999999.99')).toBe(9999999999999999n);
  });

  it('computes percentage shares in integers', () => {
    expect(percentOf(1n, 3n)).toBe(33.3);
    expect(percentOf(2n, 3n)).toBe(66.7);
    expect(percentOf(5n, 0n)).toBe(0);
  });

  it('knows currency precision', () => {
    expect(currencyDecimals('INR')).toBe(2);
    expect(currencyDecimals('JPY')).toBe(0);
  });
});

describe('time periods (user time zone)', () => {
  it('computes month boundaries in the user zone, not UTC', () => {
    // 20:00 UTC on Jan 31 is already Feb 1 in India.
    const now = new Date('2026-01-31T20:00:00Z');
    expect(periodRange('this_month', now, 'Asia/Kolkata')).toEqual({
      from: '2026-02-01',
      to: '2026-02-28',
    });
    expect(periodRange('this_month', now, 'America/New_York')).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
    expect(periodRange('last_month', now, 'Asia/Kolkata')).toEqual({
      from: '2026-01-01',
      to: '2026-01-31',
    });
  });

  it('handles weeks (Monday start), leap years and rolling windows', () => {
    const now = new Date('2028-02-29T12:00:00Z'); // Tuesday, leap day
    expect(periodRange('this_week', now, 'UTC')).toEqual({ from: '2028-02-28', to: '2028-03-05' });
    expect(periodRange('this_month', now, 'UTC')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(periodRange('last_30_days', now, 'UTC')).toEqual({
      from: '2028-01-31',
      to: '2028-02-29',
    });
    expect(periodRange('yesterday', now, 'UTC')).toEqual({ from: '2028-02-28', to: '2028-02-28' });
  });

  it('maps instants to local dates across DST changes', () => {
    // US DST starts 2026-03-08 at 02:00 local.
    expect(localDate(new Date('2026-03-08T06:59:00Z'), 'America/New_York')).toBe('2026-03-08');
    expect(localDate(new Date('2026-03-08T04:59:00Z'), 'America/New_York')).toBe('2026-03-07');
    expect(localNoon('2026-03-08', 'America/New_York').toISOString()).toBe(
      '2026-03-08T16:00:00.000Z',
    );
    expect(localNoon('2026-03-07', 'America/New_York').toISOString()).toBe(
      '2026-03-07T17:00:00.000Z',
    );
  });
});

describe('csv', () => {
  it('quotes separators and quotes', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(['x', 'y'])).toBe('x; y');
    expect(csvRow(['a', 1])).toBe('a,1\r\n');
  });

  it('neutralises spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
  });
});

describe('slugify', () => {
  it('creates stable slugs', () => {
    expect(slugify('Food & Dining')).toBe('food-dining');
    expect(slugify('  Kids’ School  ')).toBe('kids-school');
    expect(slugify('Café')).toBe('cafe');
  });
});
