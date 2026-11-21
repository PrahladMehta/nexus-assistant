import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors/app-error.js';
import {
  PaginationQuery,
  buildPage,
  decodeCursor,
  encodeCursor,
} from '../../src/core/http/pagination.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('pagination', () => {
  it('round-trips cursors', () => {
    const cursor = { sortKey: '2026-01-01T00:00:00.000Z', id: id(1) };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it('returns null for an absent cursor and a 400 for a malformed one', () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(() => decodeCursor('garbage')).toThrow(AppError);
    expect(() => decodeCursor(Buffer.from('{"s":1}').toString('base64url'))).toThrow(
      /Invalid pagination cursor/,
    );
  });

  it('builds a page from limit+1 rows', () => {
    const rows = [1, 2, 3].map((n) => ({ n, id: id(n) }));
    const page = buildPage(rows, 2, (r) => ({ sortKey: String(r.n), id: r.id }));
    expect(page.items).toHaveLength(2);
    expect(decodeCursor(page.nextCursor!)).toEqual({ sortKey: '2', id: id(2) });

    const last = buildPage(rows.slice(0, 2), 2, (r) => ({ sortKey: String(r.n), id: r.id }));
    expect(last.nextCursor).toBeNull();
  });

  it('validates limit bounds with defaults', () => {
    expect(PaginationQuery.parse({})).toEqual({ limit: 20 });
    expect(PaginationQuery.parse({ limit: '50' }).limit).toBe(50);
    expect(PaginationQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(PaginationQuery.safeParse({ limit: '101' }).success).toBe(false);
  });
});
