import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { NotFoundError } from '../../core/errors/app-error.js';
import { AuditService } from '../audit/audit.service.js';
import { UsersRepository } from './users.repository.js';
import { toPublicUser, type PublicUser } from './users.types.js';
import type { UpdateProfileBody } from './users.validation.js';

export class UsersService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async getProfile(userId: string): Promise<PublicUser> {
    const user = await new UsersRepository(this.db).findById(userId);
    if (!user) throw new NotFoundError('User');
    return toPublicUser(user);
  }

  async updateProfile(
    userId: string,
    body: UpdateProfileBody,
    ctx: RequestContext,
  ): Promise<PublicUser> {
    return this.db.transaction(async (tx) => {
      const updated = await new UsersRepository(tx).update(
        userId,
        { displayName: body.displayName },
        this.clock.now(),
      );
      if (!updated) throw new NotFoundError('User');
      await new AuditService(tx).record(
        {
          userId,
          actorType: 'user',
          action: 'user.profile_updated',
          resourceType: 'user',
          resourceId: userId,
        },
        ctx,
      );
      return toPublicUser(updated);
    });
  }
}
