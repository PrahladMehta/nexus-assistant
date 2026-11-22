import { z } from 'zod';
import { isValidTimeZone } from '../../core/time/clock.js';

const SUPPORTED_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

export const TimeZone = z
  .string()
  .max(64)
  .refine(isValidTimeZone, 'Must be a valid IANA time zone, e.g. Asia/Kolkata');

export const Locale = z
  .string()
  .max(35)
  .refine((value) => {
    try {
      return (
        Intl.getCanonicalLocales(value).length === 1 &&
        Intl.DateTimeFormat.supportedLocalesOf(value).length === 1
      );
    } catch {
      return false;
    }
  }, 'Must be a valid BCP 47 locale, e.g. en-IN');

export const CurrencyCode = z
  .string()
  .refine(
    (c) => /^[A-Z]{3}$/.test(c) && SUPPORTED_CURRENCIES.has(c),
    'Must be a supported ISO 4217 code in upper case, e.g. INR',
  );

/** in_app = Daily digest conversation; email = to the user's own Google address (needs Google). */
export const DigestChannel = z.enum(['in_app', 'email']);

export const PatchSettingsBody = z
  .strictObject({
    timezone: TimeZone.optional(),
    locale: Locale.optional(),
    defaultCurrency: CurrencyCode.optional(),
    digestEnabled: z.boolean().optional(),
    digestLocalTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be HH:MM in 24-hour time')
      .optional(),
    digestChannels: z.array(DigestChannel).min(1).max(5).optional(),
    /** Replaces the whole map. Relaxing a tool below its default only works if the tool allows it. */
    policyOverrides: z
      .record(
        z
          .string()
          .regex(
            /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/,
            'Must be a tool name, e.g. calendar.createEvent',
          ),
        z.enum(['auto', 'confirm', 'approve']),
      )
      .refine((o) => Object.keys(o).length <= 50, 'At most 50 overrides')
      .optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'Provide at least one setting to update');

export type PatchSettingsBody = z.infer<typeof PatchSettingsBody>;
