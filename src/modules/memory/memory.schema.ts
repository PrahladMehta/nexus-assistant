import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  real,
  text,
  timestamp,
  unique,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';
import { users } from '../users/users.schema.js';
import { agentRuns } from '../agent/agent.schema.js';

/** Fixed so local (nomic-embed-text) and production (gemini-embedding-001 @768) match. */
export const EMBEDDING_DIMENSIONS = 768;

export const memoryKind = pgEnum('memory_kind', ['preference', 'fact', 'person', 'instruction']);
export const memorySource = pgEnum('memory_source', ['explicit', 'inferred']);

export const memories = pgTable(
  'memories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: memoryKind('kind').notNull(),
    content: text('content').notNull(),
    source: memorySource('source').notNull(),
    sourceRunId: uuid('source_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    confidence: real('confidence').notNull().default(1),
    /** NULL until embedded (embedding failures never block saving; reconciliation retries). */
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
    embeddingModel: text('embedding_model'),
    pinned: boolean('pinned').notNull().default(false),
    useCount: integer('use_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('memories_user_idx')
      .on(t.userId, t.createdAt.desc())
      .where(sql`${t.deletedAt} IS NULL`),
    index('memories_embedding_hnsw')
      .using('hnsw', t.embedding.op('vector_cosine_ops'))
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

export const knowledgeSourceType = pgEnum('knowledge_source_type', [
  'notion_page',
  'url',
  'email',
  'note',
]);

/** Chunks of saved content (web summaries, Jarvis-created notes) for semantic search. */
export const knowledgeChunks = pgTable(
  'knowledge_chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceType: knowledgeSourceType('source_type').notNull(),
    sourceId: text('source_id').notNull(),
    sourceUrl: text('source_url'),
    title: text('title'),
    chunkIndex: integer('chunk_index').notNull(),
    content: text('content').notNull(),
    contentHash: text('content_hash').notNull(),
    tokenCount: integer('token_count').notNull(),
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }),
    embeddingModel: text('embedding_model'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('knowledge_chunks_source_uq').on(t.userId, t.sourceType, t.sourceId, t.chunkIndex),
    index('knowledge_chunks_embedding_hnsw').using('hnsw', t.embedding.op('vector_cosine_ops')),
  ],
);

export type MemoryRow = typeof memories.$inferSelect;
export type KnowledgeChunkRow = typeof knowledgeChunks.$inferSelect;
