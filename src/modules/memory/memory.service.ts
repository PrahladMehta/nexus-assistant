import { createHash } from 'node:crypto';
import {
  and,
  cosineDistance,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import type { RequestContext } from '../../core/http/request-context.js';
import { ConflictError, NotFoundError } from '../../core/errors/app-error.js';
import { buildPage, decodeCursor } from '../../core/http/pagination.js';
import { estimateTokens } from '../../core/text/tokens.js';
import { AuditService } from '../audit/audit.service.js';
import type { Embedder } from './embeddings.js';
import {
  knowledgeChunks,
  memories,
  type KnowledgeChunkRow,
  type MemoryRow,
} from './memory.schema.js';

export const MAX_MEMORIES_PER_USER = 500;
/** Cosine similarity above which a new memory is treated as a restatement of an old one. */
const DUPLICATE_SIMILARITY = 0.92;
/** Minimum similarity for a memory to count as relevant context. */
const RELEVANCE_SIMILARITY = 0.35;

export type MemoryKind = MemoryRow['kind'];

export interface Memory {
  id: string;
  kind: MemoryKind;
  content: string;
  source: MemoryRow['source'];
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export const toMemory = (r: MemoryRow): Memory => ({
  id: r.id,
  kind: r.kind,
  content: r.content,
  source: r.source,
  pinned: r.pinned,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
});

const normalizeText = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!]+$/, '')
    .trim();

/**
 * Personal memory: short facts and preferences the user wants Jarvis to keep.
 * Retrieval is semantic (pgvector, cosine) with a text-search fallback when an
 * embedding is unavailable. Embedding failures never block saving.
 */
export class MemoryService {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly embedder: Embedder,
  ) {}

  private async embedOne(text: string): Promise<number[] | null> {
    try {
      const [v] = await this.embedder.embed([text]);
      return v ?? null;
    } catch (err) {
      this.logger.warn({ err }, 'embedding failed; saving without a vector');
      return null;
    }
  }

  async remember(
    userId: string,
    input: {
      content: string;
      kind: MemoryKind;
      source: MemoryRow['source'];
      runId?: string;
      pinned?: boolean;
    },
    ctx: RequestContext,
  ): Promise<{ memory: Memory; created: boolean }> {
    const content = input.content.trim();
    const embedding = await this.embedOne(content);
    const now = this.clock.now();

    // Same fact restated → update instead of duplicating.
    const existing = await this.db
      .select()
      .from(memories)
      .where(and(eq(memories.userId, userId), isNull(memories.deletedAt)))
      .orderBy(desc(memories.createdAt))
      .limit(MAX_MEMORIES_PER_USER);
    let duplicate = existing.find((m) => normalizeText(m.content) === normalizeText(content));
    if (!duplicate && embedding) {
      const [nearest] = await this.db
        .select({ row: memories, distance: cosineDistance(memories.embedding, embedding) })
        .from(memories)
        .where(
          and(
            eq(memories.userId, userId),
            isNull(memories.deletedAt),
            eq(memories.embeddingModel, this.embedder.model),
          ),
        )
        .orderBy(cosineDistance(memories.embedding, embedding))
        .limit(1);
      if (
        nearest &&
        1 - Number(nearest.distance) >= DUPLICATE_SIMILARITY &&
        nearest.row.kind === input.kind
      )
        duplicate = nearest.row;
    }
    if (duplicate) {
      const [row] = await this.db
        .update(memories)
        .set({
          content,
          embedding: embedding ?? duplicate.embedding,
          embeddingModel: embedding ? this.embedder.model : duplicate.embeddingModel,
          source: input.source === 'explicit' ? 'explicit' : duplicate.source,
          updatedAt: now,
        })
        .where(eq(memories.id, duplicate.id))
        .returning();
      return { memory: toMemory(row!), created: false };
    }
    if (existing.length >= MAX_MEMORIES_PER_USER) {
      throw new ConflictError(
        `You have ${MAX_MEMORIES_PER_USER} memories; delete some before adding more`,
      );
    }
    const [row] = await this.db
      .insert(memories)
      .values({
        userId,
        kind: input.kind,
        content,
        source: input.source,
        sourceRunId: input.runId ?? null,
        confidence: input.source === 'explicit' ? 1 : 0.7,
        embedding,
        embeddingModel: embedding ? this.embedder.model : null,
        pinned: input.pinned ?? false,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    await new AuditService(this.db).record(
      {
        userId,
        actorType: input.runId ? 'agent' : 'user',
        actorId: input.runId ?? userId,
        action: 'memory.created',
        resourceType: 'memory',
        resourceId: row!.id,
        runId: input.runId,
        metadata: { kind: input.kind, source: input.source },
      },
      ctx,
    );
    return { memory: toMemory(row!), created: true };
  }

  /** Pinned memories plus the most relevant ones for `query` (semantic, then text fallback). */
  async relevant(userId: string, query: string, limit: number): Promise<Memory[]> {
    const pinned = await this.db
      .select()
      .from(memories)
      .where(
        and(eq(memories.userId, userId), isNull(memories.deletedAt), eq(memories.pinned, true)),
      )
      .limit(20);
    const found = await this.search(userId, query, limit);
    const byId = new Map([...pinned, ...found].map((m) => [m.id, m]));
    const rows = [...byId.values()].slice(0, limit + pinned.length);
    if (rows.length) {
      await this.db
        .update(memories)
        .set({ lastUsedAt: this.clock.now(), useCount: sql`${memories.useCount} + 1` })
        .where(
          inArray(
            memories.id,
            rows.map((r) => r.id),
          ),
        );
    }
    return rows.map(toMemory);
  }

  async search(userId: string, query: string, limit: number): Promise<MemoryRow[]> {
    const base = and(eq(memories.userId, userId), isNull(memories.deletedAt));
    const embedding = query.trim() ? await this.embedOne(query) : null;
    if (embedding) {
      const rows = await this.db
        .select({ row: memories, distance: cosineDistance(memories.embedding, embedding) })
        .from(memories)
        .where(
          and(
            base,
            isNotNull(memories.embedding),
            eq(memories.embeddingModel, this.embedder.model),
          ),
        )
        .orderBy(cosineDistance(memories.embedding, embedding))
        .limit(limit);
      const relevant = rows
        .filter((r) => 1 - Number(r.distance) >= RELEVANCE_SIMILARITY)
        .map((r) => r.row);
      if (relevant.length) return relevant;
    }
    // Fallback: any word of the query appears in the memory.
    const words =
      query
        .toLowerCase()
        .match(/[\p{L}\p{N}]{3,}/gu)
        ?.slice(0, 8) ?? [];
    if (!words.length) return [];
    return this.db
      .select()
      .from(memories)
      .where(
        and(
          base,
          or(
            ...words.map((w) =>
              ilike(memories.content, `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`),
            ),
          ),
        ),
      )
      .orderBy(desc(memories.updatedAt))
      .limit(limit);
  }

  async list(
    userId: string,
    query: { kind?: MemoryKind; q?: string; limit: number; cursor?: string },
  ) {
    const cursor = decodeCursor(query.cursor);
    const rows = await this.db
      .select()
      .from(memories)
      .where(
        and(
          eq(memories.userId, userId),
          isNull(memories.deletedAt),
          query.kind ? eq(memories.kind, query.kind) : undefined,
          query.q
            ? ilike(memories.content, `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
            : undefined,
          cursor
            ? or(
                lt(memories.createdAt, new Date(cursor.sortKey)),
                and(eq(memories.createdAt, new Date(cursor.sortKey)), lt(memories.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(memories.createdAt), desc(memories.id))
      .limit(query.limit + 1);
    const page = buildPage(rows, query.limit, (r) => ({
      sortKey: r.createdAt.toISOString(),
      id: r.id,
    }));
    return { items: page.items.map(toMemory), nextCursor: page.nextCursor };
  }

  private async owned(userId: string, id: string): Promise<MemoryRow> {
    const [row] = await this.db
      .select()
      .from(memories)
      .where(and(eq(memories.id, id), eq(memories.userId, userId), isNull(memories.deletedAt)))
      .limit(1);
    if (!row) throw new NotFoundError('Memory');
    return row;
  }

  async get(userId: string, id: string): Promise<Memory> {
    return toMemory(await this.owned(userId, id));
  }

  async update(
    userId: string,
    id: string,
    patch: { content?: string; kind?: MemoryKind; pinned?: boolean },
    ctx: RequestContext,
  ) {
    await this.owned(userId, id);
    const set: Partial<typeof memories.$inferInsert> = { updatedAt: this.clock.now() };
    if (patch.kind) set.kind = patch.kind;
    if (patch.pinned !== undefined) set.pinned = patch.pinned;
    if (patch.content) {
      set.content = patch.content.trim();
      set.source = 'explicit'; // edited by the user
      const embedding = await this.embedOne(set.content);
      set.embedding = embedding;
      set.embeddingModel = embedding ? this.embedder.model : null;
    }
    const [row] = await this.db.update(memories).set(set).where(eq(memories.id, id)).returning();
    await new AuditService(this.db).record(
      {
        userId,
        actorType: 'user',
        action: 'memory.updated',
        resourceType: 'memory',
        resourceId: id,
        metadata: { fields: Object.keys(patch) },
      },
      ctx,
    );
    return toMemory(row!);
  }

  async forget(
    userId: string,
    id: string,
    ctx: RequestContext,
    actor: { type: 'user' } | { type: 'agent'; runId: string },
  ) {
    const row = await this.owned(userId, id);
    await this.db
      .update(memories)
      .set({ deletedAt: this.clock.now(), embedding: null })
      .where(eq(memories.id, id));
    await new AuditService(this.db).record(
      {
        userId,
        actorType: actor.type,
        actorId: actor.type === 'agent' ? actor.runId : userId,
        action: 'memory.deleted',
        resourceType: 'memory',
        resourceId: id,
        runId: actor.type === 'agent' ? actor.runId : undefined,
        metadata: { kind: row.kind },
      },
      ctx,
    );
    return toMemory(row);
  }

  /** Reconciliation: embed memories saved while the embedding model was unavailable. */
  async embedMissing(limit = 50): Promise<number> {
    const rows = await this.db
      .select()
      .from(memories)
      .where(
        and(
          isNull(memories.deletedAt),
          or(
            isNull(memories.embedding),
            sql`${memories.embeddingModel} IS DISTINCT FROM ${this.embedder.model}`,
          ),
        ),
      )
      .limit(limit);
    if (!rows.length) return 0;
    const vectors = await this.embedder.embed(rows.map((r) => r.content));
    for (const [i, r] of rows.entries()) {
      await this.db
        .update(memories)
        .set({ embedding: vectors[i], embeddingModel: this.embedder.model })
        .where(eq(memories.id, r.id));
    }
    return rows.length;
  }
}

// ── knowledge (semantic search over saved content) ─────────────────
const CHUNK_CHARS = 1500;
const CHUNK_OVERLAP = 200;

/** ~1500-char chunks with 200 chars of overlap, preferring paragraph/sentence breaks. */
export function chunkText(text: string): string[] {
  const clean = text.replace(/\s+\n/g, '\n').trim();
  if (clean.length <= CHUNK_CHARS) return clean ? [clean] : [];
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + CHUNK_CHARS);
    if (end < clean.length) {
      const slice = clean.slice(start, end);
      const brk = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('. '));
      if (brk > CHUNK_CHARS * 0.6) end = start + brk + 1;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return chunks.filter(Boolean);
}

export interface KnowledgeHit {
  title: string | null;
  sourceType: KnowledgeChunkRow['sourceType'];
  sourceId: string;
  sourceUrl: string | null;
  content: string;
  similarity: number;
}

export class KnowledgeService {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    private readonly embedder: Embedder,
  ) {}

  /** (Re)indexes one source: replaces its chunks. Best effort — callers may ignore failures. */
  async index(
    userId: string,
    input: {
      sourceType: KnowledgeChunkRow['sourceType'];
      sourceId: string;
      sourceUrl?: string;
      title?: string;
      text: string;
    },
  ): Promise<number> {
    const chunks = chunkText(input.text).slice(0, 50);
    const vectors = chunks.length ? await this.embedder.embed(chunks) : [];
    await this.db.transaction(async (tx) => {
      await tx
        .delete(knowledgeChunks)
        .where(
          and(
            eq(knowledgeChunks.userId, userId),
            eq(knowledgeChunks.sourceType, input.sourceType),
            eq(knowledgeChunks.sourceId, input.sourceId),
          ),
        );
      if (!chunks.length) return;
      await tx.insert(knowledgeChunks).values(
        chunks.map((content, i) => ({
          userId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          sourceUrl: input.sourceUrl ?? null,
          title: input.title ?? null,
          chunkIndex: i,
          content,
          contentHash: createHash('sha256').update(content).digest('hex'),
          tokenCount: estimateTokens(content),
          embedding: vectors[i],
          embeddingModel: this.embedder.model,
        })),
      );
    });
    return chunks.length;
  }

  async search(userId: string, query: string, limit: number): Promise<KnowledgeHit[]> {
    const [embedding] = await this.embedder.embed([query]);
    if (!embedding) return [];
    const rows = await this.db
      .select({
        row: knowledgeChunks,
        distance: cosineDistance(knowledgeChunks.embedding, embedding),
      })
      .from(knowledgeChunks)
      .where(
        and(
          eq(knowledgeChunks.userId, userId),
          eq(knowledgeChunks.embeddingModel, this.embedder.model),
        ),
      )
      .orderBy(cosineDistance(knowledgeChunks.embedding, embedding))
      .limit(limit);
    return rows
      .map(({ row, distance }) => ({
        title: row.title,
        sourceType: row.sourceType,
        sourceId: row.sourceId,
        sourceUrl: row.sourceUrl,
        content: row.content,
        similarity: Math.round((1 - Number(distance)) * 1000) / 1000,
      }))
      .filter((h) => h.similarity >= RELEVANCE_SIMILARITY);
  }
}
