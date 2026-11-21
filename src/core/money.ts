/**
 * Money as integer minor units (bigint) — never floats. Storage is NUMERIC(14,2), so at
 * most 2 decimal places are supported (3-decimal currencies such as KWD are rejected).
 */
export const STORAGE_SCALE = 2;
const MAX_MINOR = 10n ** 14n - 1n; // NUMERIC(14,2) upper bound in minor units

export class MoneyError extends Error {}

/** Decimal places a currency uses (JPY 0, INR/USD 2, KWD 3). */
export function currencyDecimals(currency: string): number {
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/**
 * Parses "450", "450.5", 450.5 or "1,250.00" into minor units at storage scale (2),
 * enforcing the currency's own precision. Numbers are converted via their shortest
 * decimal string, so 0.1 + 0.2 style artefacts never reach storage.
 */
export function toMinorUnits(input: string | number, currency: string): bigint {
  const text = (typeof input === 'number' ? numberToDecimalString(input) : input)
    .trim()
    .replace(/,/g, '');
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new MoneyError(`"${input}" is not a valid positive amount`);
  const [, whole, frac = ''] = match;
  const allowed = Math.min(currencyDecimals(currency), STORAGE_SCALE);
  if (currencyDecimals(currency) > STORAGE_SCALE) {
    throw new MoneyError(
      `${currency} uses ${currencyDecimals(currency)} decimal places, which is not supported`,
    );
  }
  const significantFrac = frac.replace(/0+$/, '');
  if (significantFrac.length > allowed) {
    throw new MoneyError(
      `${currency} amounts allow at most ${allowed} decimal place${allowed === 1 ? '' : 's'}`,
    );
  }
  const minor =
    BigInt(whole!) * 10n ** BigInt(STORAGE_SCALE) +
    BigInt(significantFrac.padEnd(STORAGE_SCALE, '0') || '0');
  if (minor <= 0n) throw new MoneyError('Amount must be greater than zero');
  if (minor > MAX_MINOR) throw new MoneyError('Amount is too large');
  return minor;
}

function numberToDecimalString(n: number): string {
  if (!Number.isFinite(n)) throw new MoneyError('Amount must be a finite number');
  // toString can produce exponent form for tiny/huge values; normalise those.
  return /e/i.test(String(n)) ? n.toFixed(STORAGE_SCALE) : String(n);
}

/** Minor units → NUMERIC string with exactly 2 decimals ("450.00"). */
export function fromMinorUnits(minor: bigint): string {
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const s = abs.toString().padStart(STORAGE_SCALE + 1, '0');
  return `${negative ? '-' : ''}${s.slice(0, -STORAGE_SCALE)}.${s.slice(-STORAGE_SCALE)}`;
}

/** NUMERIC string from Postgres ("12.5", "450.00", "0") → minor units. */
export function numericToMinor(value: string): bigint {
  const negative = value.startsWith('-');
  const [whole, frac = ''] = value.replace('-', '').split('.');
  const minor =
    BigInt(whole || '0') * 10n ** BigInt(STORAGE_SCALE) +
    BigInt(frac.padEnd(STORAGE_SCALE, '0').slice(0, STORAGE_SCALE) || '0');
  return negative ? -minor : minor;
}

/** Share of a total as a percentage with one decimal, computed in integers. */
export function percentOf(part: bigint, total: bigint): number {
  if (total === 0n) return 0;
  return Number((part * 1000n + total / 2n) / total) / 10;
}

export function formatMoney(minor: bigint, currency: string, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(
    Number(fromMinorUnits(minor)),
  );
}
