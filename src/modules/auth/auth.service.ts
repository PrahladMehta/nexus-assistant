import type { Config } from '../../config/env.js';
import type { Database, DbExecutor } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { RequestContext } from '../../core/http/request-context.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  UnauthenticatedError,
  ValidationError,
} from '../../core/errors/app-error.js';
import {
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
} from '../../core/security/session-token.js';
import { AuditService } from '../audit/audit.service.js';
import { SettingsRepository } from '../settings/settings.repository.js';
import { UsersRepository } from '../users/users.repository.js';
import { toPublicUser, type PublicUser } from '../users/users.types.js';
import { SessionsRepository } from './auth.repository.js';
import type { AuthContext, AuthResult, IssuedSession } from './auth.types.js';
import type { ChangePasswordBody, LoginBody, RegisterBody } from './auth.validation.js';
import {
  burnPasswordVerification,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from './password.js';

/** Don't write last_seen_at on every request — once a minute is enough for idle expiry. */
const TOUCH_INTERVAL_MS = 60_000;

const INVALID_CREDENTIALS = 'Invalid email or password';

function isUniqueViolation(err: unknown): boolean {
  const pgErr = (err as { cause?: { code?: string }; code?: string }) ?? {};
  return pgErr.code === '23505' || pgErr.cause?.code === '23505';
}

export class AuthService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly config: Config['auth'],
  ) {}

  async register(body: RegisterBody, ctx: RequestContext): Promise<AuthResult> {
    if (!this.config.registrationEnabled) {
      throw new ForbiddenError('Registration is disabled');
    }
    const problem = passwordProblem(body.password, body.email);
    if (problem)
      throw new ValidationError('Password does not meet requirements', [
        { path: 'body.password', message: problem },
      ]);

    const passwordHash = await hashPassword(body.password);
    try {
      return await this.db.transaction(async (tx) => {
        const user = await new UsersRepository(tx).create({
          email: body.email,
          passwordHash,
          displayName: body.displayName ?? null,
        });
        await new SettingsRepository(tx).createDefaults(
          user.id,
          body.timezone ? { timezone: body.timezone } : {},
        );
        const session = await this.issueSession(tx, user.id, ctx);
        await new AuditService(tx).record(
          {
            userId: user.id,
            actorType: 'user',
            action: 'auth.registered',
            resourceType: 'user',
            resourceId: user.id,
          },
          ctx,
        );
        return { user: toPublicUser(user), session };
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw new ConflictError('An account with this email already exists');
      throw err;
    }
  }

  async login(body: LoginBody, ctx: RequestContext): Promise<AuthResult> {
    const audit = new AuditService(this.db);
    const user = await new UsersRepository(this.db).findByEmail(body.email);

    if (!user) {
      await burnPasswordVerification(body.password);
      await audit.record(
        {
          userId: null,
          actorType: 'user',
          action: 'auth.login_failed',
          metadata: { reason: 'unknown_email' },
        },
        ctx,
      );
      throw new UnauthenticatedError(INVALID_CREDENTIALS);
    }
    const passwordOk = await verifyPassword(user.passwordHash, body.password);
    if (!passwordOk || user.status !== 'active') {
      await audit.record(
        {
          userId: user.id,
          actorType: 'user',
          action: 'auth.login_failed',
          metadata: { reason: passwordOk ? 'account_disabled' : 'bad_password' },
        },
        ctx,
      );
      throw new UnauthenticatedError(INVALID_CREDENTIALS);
    }

    return this.db.transaction(async (tx) => {
      const session = await this.issueSession(tx, user.id, ctx);
      await new AuditService(tx).record(
        {
          userId: user.id,
          actorType: 'user',
          action: 'auth.login_succeeded',
          resourceType: 'session',
          resourceId: session.sessionId,
        },
        ctx,
      );
      return { user: toPublicUser(user), session };
    });
  }

  async logout(auth: AuthContext, ctx: RequestContext): Promise<void> {
    await this.db.transaction(async (tx) => {
      await new SessionsRepository(tx).revoke(auth.sessionId, auth.userId, this.clock.now());
      await new AuditService(tx).record(
        {
          userId: auth.userId,
          actorType: 'user',
          action: 'auth.logout',
          resourceType: 'session',
          resourceId: auth.sessionId,
        },
        ctx,
      );
    });
  }

  /** Resolves a raw session token into an AuthContext, enforcing absolute + idle expiry. */
  async authenticate(
    token: string,
    via: AuthContext['via'],
  ): Promise<AuthContext & { user: PublicUser }> {
    if (!isWellFormedSessionToken(token))
      throw new UnauthenticatedError('Invalid or expired session');
    const repo = new SessionsRepository(this.db);
    const found = await repo.findByTokenHash(hashSessionToken(token));
    if (!found) throw new UnauthenticatedError('Invalid or expired session');

    const { session, user } = found;
    const now = this.clock.now();
    const idleDeadline = session.lastSeenAt.getTime() + this.config.idleTtlMs;
    if (session.expiresAt <= now || idleDeadline <= now.getTime() || user.status !== 'active') {
      throw new UnauthenticatedError('Invalid or expired session');
    }
    if (now.getTime() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      await repo.touch(session.id, now);
    }
    return { userId: user.id, sessionId: session.id, via, user: toPublicUser(user) };
  }

  /** Changes the password and revokes every other session of the user. */
  async changePassword(
    auth: AuthContext,
    body: ChangePasswordBody,
    ctx: RequestContext,
  ): Promise<{ revokedSessions: number }> {
    const users = new UsersRepository(this.db);
    const user = await users.findById(auth.userId);
    if (!user) throw new UnauthenticatedError();
    if (!(await verifyPassword(user.passwordHash, body.currentPassword))) {
      throw new AppError('VALIDATION_ERROR', 'Current password is incorrect', [
        { path: 'body.currentPassword', message: 'Incorrect password' },
      ]);
    }
    const problem = passwordProblem(body.newPassword, user.email);
    if (problem)
      throw new ValidationError('Password does not meet requirements', [
        { path: 'body.newPassword', message: problem },
      ]);
    if (body.newPassword === body.currentPassword) {
      throw new ValidationError('New password must differ from the current one', [
        { path: 'body.newPassword', message: 'Must differ from the current password' },
      ]);
    }

    const passwordHash = await hashPassword(body.newPassword);
    return this.db.transaction(async (tx) => {
      const now = this.clock.now();
      await new UsersRepository(tx).update(user.id, { passwordHash }, now);
      const revokedSessions = await new SessionsRepository(tx).revokeAllForUser(
        user.id,
        now,
        auth.sessionId,
      );
      await new AuditService(tx).record(
        {
          userId: user.id,
          actorType: 'user',
          action: 'auth.password_changed',
          resourceType: 'user',
          resourceId: user.id,
          metadata: { revokedSessions },
        },
        ctx,
      );
      return { revokedSessions };
    });
  }

  private async issueSession(
    tx: DbExecutor,
    userId: string,
    ctx: RequestContext,
  ): Promise<IssuedSession> {
    const now = this.clock.now();
    const token = generateSessionToken();
    const expiresAt = new Date(now.getTime() + this.config.absoluteTtlMs);
    const session = await new SessionsRepository(tx).create({
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt,
      now,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
    return { token, sessionId: session.id, expiresAt };
  }
}
