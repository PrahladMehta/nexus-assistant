import { defineConfig } from 'vitest/config';

import { TEST_DATABASE_URL } from './tests/helpers/test-env.js';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/helpers/global-setup.ts'],
    // Integration tests share one database and truncate between tests.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      APP_ENV: 'test',
      PUBLIC_BASE_URL: 'http://localhost:3000',
      CORS_ORIGINS: 'http://localhost:5173',
      LOG_LEVEL: 'silent',
      DATABASE_URL: TEST_DATABASE_URL,
      TEST_DATABASE_URL,
      DATABASE_POOL_MAX: '5',
      // Fixed test-only key (never used outside tests).
      ENCRYPTION_KEYS: 'v1:dGVzdC1vbmx5LWtleS1ub3QtZm9yLXByb2R1Y3Rpb24=',
      ENCRYPTION_KEY_CURRENT: 'v1',
      EMBEDDING_PROVIDER: 'scripted',
    },
  },
});
