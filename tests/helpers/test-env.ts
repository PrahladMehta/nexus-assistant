/** Shared by vitest.config.ts (worker env) and global-setup.ts (runs in the main process). */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://jarvis:jarvis@localhost:5434/jarvis_test';
