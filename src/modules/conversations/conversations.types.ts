import type { ConversationRow, MessageRow } from './conversations.schema.js';

export type ConversationKind = ConversationRow['kind'];
export type MessageRole = MessageRow['role'];

export interface Conversation {
  id: string;
  title: string | null;
  kind: ConversationKind;
  archivedAt: string | null;
  lastMessageAt: string;
  createdAt: string;
}

export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  contentJson: Record<string, unknown> | null;
  agentRunId: string | null;
  createdAt: string;
}

export interface AppendMessageInput {
  role: MessageRole;
  content: string;
  contentJson?: Record<string, unknown> | null;
  agentRunId?: string | null;
}

export function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    lastMessageAt: row.lastMessageAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversationId,
    role: row.role,
    content: row.content,
    contentJson: row.contentJson ?? null,
    agentRunId: row.agentRunId,
    createdAt: row.createdAt.toISOString(),
  };
}
