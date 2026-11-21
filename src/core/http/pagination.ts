import { z } from 'zod';
import { ValidationError } from '../errors/app-error.js';

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

export const PaginationQuery = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z.string().max(500).optional(),
});
export type PaginationQuery = z.infer<typeof PaginationQuery>;

/** Keyset cursor: the sort key of the last row plus its id (tie-breaker). */
export interface Cursor {
  sortKey: string;
  id: string;
}

const CursorShape = z.object({ s: z.string(), i: z.uuid() });

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify({ s: cursor.sortKey, i: cursor.id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const parsed = CursorShape.parse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')));
    return { sortKey: parsed.s, id: parsed.i };
  } catch {
    throw new ValidationError('Invalid pagination cursor', [
      { path: 'query.cursor', message: 'Malformed cursor' },
    ]);
  }
}

/**
 * Repositories fetch `limit + 1` rows; this trims the extra row and derives the next cursor.
 */
export function buildPage<T>(
  rows: T[],
  limit: number,
  cursorOf: (row: T) => Cursor,
): { items: T[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return { items, nextCursor: hasMore && last ? encodeCursor(cursorOf(last)) : null };
}
