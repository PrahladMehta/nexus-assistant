import { sql } from 'drizzle-orm';
import type { Database } from '../../src/db/client.js';

/** Refuse to run destructive helpers against anything that is not a *_test database. */
export function assertTestDatabase(url: string): void {
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to use database "${name}" for tests — its name must end with _test`);
  }
}

export async function truncateAll(db: Database): Promise<void> {
  const { rows } = await db.$client.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  );
  if (!rows.length) return;
  // Reference data seeded by migrations (built-in expense categories) survives the reset.
  const { rows: builtIn } = await db.$client.query<{ id: string; slug: string; name: string }>(
    `SELECT id, slug, name FROM expense_categories WHERE user_id IS NULL`,
  );
  const list = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
  await db.execute(sql.raw(`TRUNCATE ${list} RESTART IDENTITY CASCADE`));
  for (const c of builtIn) {
    await db.$client.query(
      `INSERT INTO expense_categories (id, user_id, slug, name) VALUES ($1, NULL, $2, $3)`,
      [c.id, c.slug, c.name],
    );
  }
}
