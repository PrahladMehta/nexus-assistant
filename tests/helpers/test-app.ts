import type { Express } from 'express';
import request from 'supertest';
import { buildApplication, type AppDeps, type Services } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config/env.js';
import { createDb, type Database } from '../../src/db/client.js';
import { createLogger } from '../../src/core/logging/logger.js';
import { FakeClock } from '../../src/core/time/clock.js';
import { RecordingDispatcher } from '../../src/modules/jobs/dispatcher.js';
import { assertTestDatabase, truncateAll } from './db.js';

export interface TestContext {
  app: Express;
  db: Database;
  clock: FakeClock;
  config: Config;
  services: Services;
  dispatcher: RecordingDispatcher;
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** One app + pool per test file; call reset() in beforeEach and close() in afterAll. */
export function createTestContext(
  mutate?: (config: Config) => void,
  overrides: Partial<
    Pick<
      AppDeps,
      | 'webhookVerifier'
      | 'processorOptions'
      | 'llm'
      | 'fetchFn'
      | 'webFetcher'
      | 'gmailLookupDelaysMs'
      | 'embedder'
    >
  > = {},
): TestContext {
  const config = loadConfig();
  mutate?.(config);
  assertTestDatabase(config.database.url);
  const handle = createDb({ url: config.database.url, poolMax: config.database.poolMax });
  const clock = new FakeClock();
  const logger = createLogger({ level: 'silent' });
  const dispatcher = new RecordingDispatcher();
  const { app, services } = buildApplication({
    config,
    db: handle.db,
    clock,
    logger,
    dispatcher,
    ...overrides,
  });
  return {
    app,
    db: handle.db,
    clock,
    config,
    services,
    dispatcher,
    reset: async () => {
      clock.set('2026-01-15T09:00:00.000Z');
      dispatcher.items.length = 0;
      dispatcher.failNext = 0;
      await truncateAll(handle.db);
    },
    close: () => handle.close(),
  };
}

export const STRONG_PASSWORD = 'correct horse battery staple';

let counter = 0;
export function uniqueEmail(prefix = 'user'): string {
  counter += 1;
  return `${prefix}${counter}@example.com`;
}

/** Registers a user as a native client and returns its bearer token. */
export async function registerUser(
  app: Express,
  overrides: Partial<{
    email: string;
    password: string;
    timezone: string;
    displayName: string;
  }> = {},
): Promise<{ token: string; userId: string; email: string }> {
  const email = overrides.email ?? uniqueEmail();
  const res = await request(app)
    .post('/api/auth/register')
    .send({
      email,
      password: overrides.password ?? STRONG_PASSWORD,
      client: 'native',
      ...overrides,
    });
  if (res.status !== 201)
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.data.session.token, userId: res.body.data.user.id, email };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
