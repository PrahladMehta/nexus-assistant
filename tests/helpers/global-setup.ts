import { runMigrations } from '../../src/db/migrate.js';
import { TEST_DATABASE_URL } from './test-env.js';
import { assertTestDatabase } from './db.js';

export default async function setup(): Promise<void> {
  const url = TEST_DATABASE_URL;
  assertTestDatabase(url);
  await runMigrations(url);
}
