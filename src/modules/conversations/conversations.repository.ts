import { and, asc, desc, eq, gt, ilike, isNotNull, isNull, lt, or } from 'drizzle-orm';
import type { DbExecutor } from '../../db/client.js';
import type { Cursor } from '../../core/http/pagination.js';
import {
  conversations,
  messages,
  type ConversationRow,
  type MessageRow,
  type NewMessageRow,
} from './conversations.schema.js';
import type { ConversationKind } from './conversations.types.js';

/** All queries are scoped by userId — there is no unscoped lookup. */
export class ConversationsRepository {
  constructor(private readonly db: DbExecutor) {}

  async create(data: {
    userId: string;
    title: string | null;
    kind: ConversationKind;
    now: Date;
  }): Promise<ConversationRow> {
    const [row] = await this.db
      .insert(conversations)
      .values({
        userId: data.userId,
        title: data.title,
        kind: data.kind,
        lastMessageAt: data.now,
        createdAt: data.now,
        updatedAt: data.now,
      })
      .returning();
    if (!row) throw new Error('Failed to insert conversation');
    return row;
  }

  async findById(userId: string, id: string): Promise<ConversationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
      .limit(1);
    return row;
  }

  /** Row-locks the conversation so concurrent appends serialise per conversation. */
  async lockById(userId: string, id: string): Promise<ConversationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.userId, userId)))
      .for('update')
      .limit(1);
    return row;
  }

  async findLatestByKind(
    userId: string,
    kind: ConversationKind,
  ): Promise<ConversationRow | undefined> {
    const [row] = await this.db
      .select()
      .from(conversations)
      .where(
        and(
          eq(conversations.userId, userId),
          eq(conversations.kind, kind),
          isNull(conversations.archivedAt),
        ),
      )
      .orderBy(desc(conversations.createdAt))
      .limit(1);
    return row;
  }

  /** Newest activity first; keyset on (last_message_at, id). Fetches limit+1 rows. */
  async list(
    userId: string,
    opts: { limit: number; cursor: Cursor | null; archived: boolean },
  ): Promise<ConversationRow[]> {
    const conditions = [
      eq(conversations.userId, userId),
      opts.archived ? isNotNull(conversations.archivedAt) : isNull(conversations.archivedAt),
    ];
    if (opts.cursor) {
      const ts = new Date(opts.cursor.sortKey);
      conditions.push(
        or(
          lt(conversations.lastMessageAt, ts),
          and(eq(conversations.lastMessageAt, ts), lt(conversations.id, opts.cursor.id)),
        )!,
      );
    }
    return this.db
      .select()
      .from(conversations)
      .where(and(...conditions))
      .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
      .limit(opts.limit + 1);
  }

  async touch(id: string, at: Date): Promise<void> {
    await this.db
      .update(conversations)
      .set({ lastMessageAt: at, updatedAt: at })
      .where(eq(conversations.id, id));
  }

  async insertMessage(data: Omit<NewMessageRow, 'id' | 'seq'>): Promise<MessageRow> {
    const [row] = await this.db.insert(messages).values(data).returning();
    if (!row) throw new Error('Failed to insert message');
    return row;
  }

  /** Keyset on seq. Fetches limit+1 rows. */
  async listMessages(
    conversationId: string,
    opts: { limit: number; afterSeq: number | null; order: 'asc' | 'desc' },
  ): Promise<MessageRow[]> {
    const conditions = [eq(messages.conversationId, conversationId)];
    if (opts.afterSeq !== null) {
      conditions.push(
        opts.order === 'asc' ? gt(messages.seq, opts.afterSeq) : lt(messages.seq, opts.afterSeq),
      );
    }
    return this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(opts.order === 'asc' ? asc(messages.seq) : desc(messages.seq))
      .limit(opts.limit + 1);
  }

  /** The most recent messages in chronological order (for building LLM context). */
  async recentMessages(conversationId: string, limit: number): Promise<MessageRow[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.seq))
      .limit(limit);
    return rows.reverse();
  }

  /** Case-insensitive substring search over the user's own messages, newest first. */
  async searchMessages(userId: string, query: string, limit: number): Promise<MessageRow[]> {
    // Escape LIKE wildcards so the query is matched literally.
    const escaped = query.replace(/[\\%_]/g, (c) => `\\${c}`);
    return this.db
      .select()
      .from(messages)
      .where(and(eq(messages.userId, userId), ilike(messages.content, `%${escaped}%`)))
      .orderBy(desc(messages.seq))
      .limit(limit);
  }
}
