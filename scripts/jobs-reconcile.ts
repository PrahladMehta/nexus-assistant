/** Runs one reconciliation pass against DATABASE_URL (ops / local debugging). */
import { buildServices } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import { createLogger } from '../src/core/logging/logger.js';
import { systemClock } from '../src/core/time/clock.js';

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
const { db, close } = createDb({ url: config.database.url, poolMax: 2 });
try {
  const report = await buildServices({ config, db, clock: systemClock, logger }).reconciler.run();
  console.log(JSON.stringify(report, null, 2));
} finally {
  await close();
}
