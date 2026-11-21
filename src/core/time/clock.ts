import { IANAZone } from 'luxon';

/** Injected everywhere "now" matters so tests can control time. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class FakeClock implements Clock {
  private current: Date;
  constructor(start: Date | string = '2026-01-15T09:00:00.000Z') {
    this.current = new Date(start);
  }
  now(): Date {
    return new Date(this.current);
  }
  set(to: Date | string): void {
    this.current = new Date(to);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

/**
 * Accepts `UTC` or canonical `Area/Location` IANA names. Legacy abbreviations such as
 * `IST` or `EST` are rejected even though ICU knows them: they are ambiguous
 * (IST = India, Ireland or Israel) and some do not observe DST correctly.
 */
const IANA_NAME = /^(UTC|[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+)$/;

export function isValidTimeZone(zone: string): boolean {
  return IANA_NAME.test(zone) && IANAZone.isValidZone(zone);
}
