import { eq } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import { userSettings, type UserSettingsRow } from './settings.schema.js';

export type SettingsPatch = Partial<
  Pick<
    UserSettingsRow,
    | 'timezone'
    | 'locale'
    | 'defaultCurrency'
    | 'digestEnabled'
    | 'digestLocalTime'
    | 'digestChannels'
    | 'policyOverrides'
  >
>;

export class SettingsRepository {
  constructor(private readonly db: DbExecutor) {}

  async get(userId: string): Promise<UserSettingsRow | undefined> {
    const [row] = await this.db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);
    return row;
  }

  async createDefaults(userId: string, overrides: SettingsPatch = {}): Promise<UserSettingsRow> {
    const [row] = await this.db
      .insert(userSettings)
      .values({ userId, ...overrides })
      .returning();
    if (!row) throw new Error('Failed to insert user settings');
    return row;
  }

  async update(
    userId: string,
    patch: SettingsPatch,
    now: Date,
  ): Promise<UserSettingsRow | undefined> {
    const [row] = await this.db
      .update(userSettings)
      .set({ ...patch, updatedAt: now })
      .where(eq(userSettings.userId, userId))
      .returning();
    return row;
  }
}
