import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { NotFoundError } from '../../core/errors/app-error.js';
import { AuditService } from '../audit/audit.service.js';
import { SettingsRepository } from './settings.repository.js';
import { toUserSettings, type UserSettings } from './settings.types.js';
import type { PatchSettingsBody } from './settings.validation.js';

export class SettingsService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async get(userId: string): Promise<UserSettings> {
    const row = await new SettingsRepository(this.db).get(userId);
    if (!row) throw new NotFoundError('Settings');
    return toUserSettings(row);
  }

  async update(
    userId: string,
    patch: PatchSettingsBody,
    ctx: RequestContext,
  ): Promise<UserSettings> {
    return this.db.transaction(async (tx) => {
      const repo = new SettingsRepository(tx);
      const before = await repo.get(userId);
      if (!before) throw new NotFoundError('Settings');
      const after = await repo.update(userId, patch, this.clock.now());
      if (!after) throw new NotFoundError('Settings');

      const previous = toUserSettings(before);
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const key of Object.keys(patch) as (keyof PatchSettingsBody)[]) {
        changes[key] = { from: previous[key], to: toUserSettings(after)[key] };
      }
      await new AuditService(tx).record(
        {
          userId,
          actorType: 'user',
          action: 'settings.updated',
          resourceType: 'user_settings',
          resourceId: userId,
          metadata: { changes },
        },
        ctx,
      );
      return toUserSettings(after);
    });
  }
}
