import type { UserSettingsRow } from './settings.schema.js';

export interface UserSettings {
  timezone: string;
  locale: string;
  defaultCurrency: string;
  digestEnabled: boolean;
  digestLocalTime: string; // HH:MM
  digestChannels: string[];
  /** Per-tool approval mode overrides (see agent policy engine). */
  policyOverrides: Record<string, 'auto' | 'confirm' | 'approve'>;
  updatedAt: string;
}

export function toUserSettings(row: UserSettingsRow): UserSettings {
  return {
    timezone: row.timezone,
    locale: row.locale,
    defaultCurrency: row.defaultCurrency,
    digestEnabled: row.digestEnabled,
    digestLocalTime: row.digestLocalTime.slice(0, 5),
    digestChannels: row.digestChannels,
    policyOverrides: (row.policyOverrides ?? {}) as UserSettings['policyOverrides'],
    updatedAt: row.updatedAt.toISOString(),
  };
}
