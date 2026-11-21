import { describe, expect, it } from 'vitest';
import { PatchSettingsBody } from '../../src/modules/settings/settings.validation.js';

describe('settings validation', () => {
  it.each(['Asia/Kolkata', 'America/New_York', 'UTC', 'Europe/London'])(
    'accepts IANA zone %s',
    (timezone) => {
      expect(PatchSettingsBody.safeParse({ timezone }).success).toBe(true);
    },
  );

  it.each(['IST', 'EST', 'Mars/Olympus', 'GMT+5:30', ''])('rejects invalid zone %s', (timezone) => {
    expect(PatchSettingsBody.safeParse({ timezone }).success).toBe(false);
  });

  it('validates currency, locale and digest time', () => {
    expect(
      PatchSettingsBody.safeParse({
        defaultCurrency: 'USD',
        locale: 'en-US',
        digestLocalTime: '07:30',
      }).success,
    ).toBe(true);
    expect(PatchSettingsBody.safeParse({ defaultCurrency: 'usd' }).success).toBe(false);
    expect(PatchSettingsBody.safeParse({ defaultCurrency: 'XYZ' }).success).toBe(false);
    expect(PatchSettingsBody.safeParse({ locale: 'not_a_locale!' }).success).toBe(false);
    expect(PatchSettingsBody.safeParse({ digestLocalTime: '24:00' }).success).toBe(false);
  });

  it('rejects empty bodies and unknown keys', () => {
    expect(PatchSettingsBody.safeParse({}).success).toBe(false);
    expect(PatchSettingsBody.safeParse({ unknownKey: {} }).success).toBe(false);
    expect(
      PatchSettingsBody.safeParse({ policyOverrides: { 'calendar.createEvent': 'auto' } }).success,
    ).toBe(true);
    expect(PatchSettingsBody.safeParse({ policyOverrides: { 'Bad Name': 'auto' } }).success).toBe(
      false,
    );
    expect(PatchSettingsBody.safeParse({ policyOverrides: { 'gmail.send': 'yolo' } }).success).toBe(
      false,
    );
  });
});
