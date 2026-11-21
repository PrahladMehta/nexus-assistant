import { and, eq, isNull, ne } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import { users, type UserRow } from '../users/users.schema.js';
import { sessions, type SessionRow } from './auth.schema.js';

export class SessionsRepository {
  constructor(private readonly db: DbExecutor) {}

  async create(data: {
    userId: string;
    tokenHash: Buffer;
    expiresAt: Date;
    now: Date;
    ip: string | null;
    userAgent: string | null;
  }): Promise<SessionRow> {
    const [row] = await this.db
      .insert(sessions)
      .values({
        userId: data.userId,
        tokenHash: data.tokenHash,
        expiresAt: data.expiresAt,
        lastSeenAt: data.now,
        createdAt: data.now,
        ip: data.ip,
        userAgent: data.userAgent,
      })
      .returning();
    if (!row) throw new Error('Failed to insert session');
    return row;
  }

  /** Non-revoked session + its user. Expiry is checked by the service (it owns the clock). */
  async findByTokenHash(
    tokenHash: Buffer,
  ): Promise<{ session: SessionRow; user: UserRow } | undefined> {
    const [row] = await this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, tokenHash), isNull(sessions.revokedAt)))
      .limit(1);
    return row;
  }

  async touch(sessionId: string, now: Date): Promise<void> {
    await this.db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, sessionId));
  }

  async revoke(sessionId: string, userId: string, now: Date): Promise<boolean> {
    const rows = await this.db
      .update(sessions)
      .set({ revokedAt: now })
      .where(
        and(eq(sessions.id, sessionId), eq(sessions.userId, userId), isNull(sessions.revokedAt)),
      )
      .returning({ id: sessions.id });
    return rows.length > 0;
  }

  async revokeAllForUser(userId: string, now: Date, exceptSessionId?: string): Promise<number> {
    const conditions = [eq(sessions.userId, userId), isNull(sessions.revokedAt)];
    if (exceptSessionId) conditions.push(ne(sessions.id, exceptSessionId));
    const rows = await this.db
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(...conditions))
      .returning({ id: sessions.id });
    return rows.length;
  }
}
