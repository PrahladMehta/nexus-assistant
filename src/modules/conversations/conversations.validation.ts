import { z } from 'zod';
import { PaginationQuery } from '../../core/http/pagination.js';

export const ConversationIdParams = z.object({ id: z.uuid('Must be a conversation id') });

export const CreateConversationBody = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
});
export type CreateConversationBody = z.infer<typeof CreateConversationBody>;

export const ListConversationsQuery = PaginationQuery.extend({
  archived: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export type ListConversationsQuery = z.infer<typeof ListConversationsQuery>;

export const ListMessagesQuery = PaginationQuery.extend({
  /** desc = newest first (load the latest page, then scroll back); asc = oldest first. */
  order: z.enum(['asc', 'desc']).default('desc'),
});
export type ListMessagesQuery = z.infer<typeof ListMessagesQuery>;

/** Hard cap on stored message size; the agent truncates its own outputs below this. */
export const MAX_MESSAGE_CHARS = 32_000;
