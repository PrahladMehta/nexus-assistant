import { eq } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import { users, type NewUserRow, type UserRow } from './users.schema.js';

export class UsersRepository {
  constructor(private readonly db: DbExecutor) {}

  async findById(id: string): Promise<UserRow | undefined> {
    const [row] = await this.db.select().from(users).where(eq(users.id, id)).limit(1);
    return row;
  }

  /** Email is citext, so this lookup is case-insensitive. */
  async findByEmail(email: string): Promise<UserRow | undefined> {
    const [row] = await this.db.select().from(users).where(eq(users.email, email)).limit(1);
    return row;
  }

  async create(data: Pick<NewUserRow, 'email' | 'passwordHash' | 'displayName'>): Promise<UserRow> {
    const [row] = await this.db.insert(users).values(data).returning();
    if (!row) throw new Error('Failed to insert user');
    return row;
  }

  async update(
    id: string,
    patch: Partial<Pick<NewUserRow, 'displayName' | 'passwordHash'>>,
    now: Date,
  ): Promise<UserRow | undefined> {
    const [row] = await this.db
      .update(users)
      .set({ ...patch, updatedAt: now })
      .where(eq(users.id, id))
      .returning();
    return row;
  }
}
