import type { Database, DbExecutor } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import { NotFoundError, ValidationError } from '../../core/errors/app-error.js';
import { buildPage, decodeCursor } from '../../core/http/pagination.js';
import { estimateMessageTokens } from '../../core/text/tokens.js';
import { ConversationsRepository } from './conversations.repository.js';
import {
  toConversation,
  toMessage,
  type AppendMessageInput,
  type Conversation,
  type ConversationKind,
  type Message,
} from './conversations.types.js';
import {
  MAX_MESSAGE_CHARS,
  type CreateConversationBody,
  type ListConversationsQuery,
  type ListMessagesQuery,
} from './conversations.validation.js';
import type { MessageRow } from './conversations.schema.js';

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export class ConversationsService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  async create(
    userId: string,
    body: CreateConversationBody,
    kind: ConversationKind = 'chat',
  ): Promise<Conversation> {
    const row = await new ConversationsRepository(this.db).create({
      userId,
      title: body.title ?? null,
      kind,
      now: this.clock.now(),
    });
    return toConversation(row);
  }

  async get(userId: string, id: string): Promise<Conversation> {
    const row = await new ConversationsRepository(this.db).findById(userId, id);
    if (!row) throw new NotFoundError('Conversation');
    return toConversation(row);
  }

  /** Returns the user's active conversation of a system kind (reminders, digest), creating it once. */
  async getOrCreateSystemConversation(
    userId: string,
    kind: Exclude<ConversationKind, 'chat'>,
    title: string,
  ): Promise<Conversation> {
    const repo = new ConversationsRepository(this.db);
    const existing = await repo.findLatestByKind(userId, kind);
    if (existing) return toConversation(existing);
    return toConversation(await repo.create({ userId, title, kind, now: this.clock.now() }));
  }

  async list(userId: string, query: ListConversationsQuery): Promise<Page<Conversation>> {
    const rows = await new ConversationsRepository(this.db).list(userId, {
      limit: query.limit,
      cursor: decodeCursor(query.cursor),
      archived: query.archived,
    });
    const page = buildPage(rows, query.limit, (r) => ({
      sortKey: r.lastMessageAt.toISOString(),
      id: r.id,
    }));
    return { items: page.items.map(toConversation), nextCursor: page.nextCursor };
  }

  async listMessages(
    userId: string,
    conversationId: string,
    query: ListMessagesQuery,
  ): Promise<Page<Message>> {
    const repo = new ConversationsRepository(this.db);
    if (!(await repo.findById(userId, conversationId))) throw new NotFoundError('Conversation');

    const cursor = decodeCursor(query.cursor);
    let afterSeq: number | null = null;
    if (cursor) {
      afterSeq = Number(cursor.sortKey);
      if (!Number.isSafeInteger(afterSeq)) throw new ValidationError('Invalid pagination cursor');
    }
    const rows = await repo.listMessages(conversationId, {
      limit: query.limit,
      afterSeq,
      order: query.order,
    });
    const page = buildPage(rows, query.limit, (r) => ({ sortKey: String(r.seq), id: r.id }));
    return { items: page.items.map(toMessage), nextCursor: page.nextCursor };
  }

  /**
   * Appends a message and bumps the conversation's activity time. Pass the caller's
   * transaction to make the append atomic with related writes (e.g. creating an agent run).
   */
  async appendMessage(
    userId: string,
    conversationId: string,
    input: AppendMessageInput,
    tx?: DbExecutor,
  ): Promise<Message> {
    if (input.content.length > MAX_MESSAGE_CHARS) {
      throw new ValidationError(`Message exceeds ${MAX_MESSAGE_CHARS} characters`, [
        { path: 'content', message: 'Too long' },
      ]);
    }
    const run = async (exec: DbExecutor) => {
      const repo = new ConversationsRepository(exec);
      const conversation = await repo.lockById(userId, conversationId);
      if (!conversation) throw new NotFoundError('Conversation');
      const now = this.clock.now();
      const row = await repo.insertMessage({
        conversationId,
        userId,
        role: input.role,
        content: input.content,
        contentJson: input.contentJson ?? null,
        agentRunId: input.agentRunId ?? null,
        tokenCount: estimateMessageTokens(input.content),
        createdAt: now,
      });
      await repo.touch(conversationId, now);
      return toMessage(row);
    };
    return tx ? run(tx) : this.db.transaction(run);
  }

  /** Most recent messages, oldest first — raw rows for the agent's context manager. */
  async recentHistory(
    userId: string,
    conversationId: string,
    limit: number,
  ): Promise<MessageRow[]> {
    const repo = new ConversationsRepository(this.db);
    if (!(await repo.findById(userId, conversationId))) throw new NotFoundError('Conversation');
    return repo.recentMessages(conversationId, limit);
  }

  async searchMessages(userId: string, query: string, limit: number): Promise<Message[]> {
    const rows = await new ConversationsRepository(this.db).searchMessages(userId, query, limit);
    return rows.map(toMessage);
  }
}
