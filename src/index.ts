import { attachDatabasePool } from '@vercel/functions';
import { loadConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { createLogger } from './core/logging/logger.js';
import { systemClock } from './core/time/clock.js';
import { createApp } from './app.js';

/**
 * Entry point for both Vercel (default export of the Express app) and local `npm run dev`
 * (listens on PORT when not running on Vercel).
 */
const config = loadConfig();
const logger = createLogger({ level: config.logLevel, pretty: config.appEnv === 'local' });
const { db, pool } = createDb({
  url: config.database.url,
  poolMax: config.database.poolMax,
  onError: (err) => logger.error({ err }, 'idle database client error'),
});

if (config.isVercel) {
  // Lets Fluid Compute close idle pool clients before an instance is suspended.
  attachDatabasePool(pool);
}

const app = createApp({ config, db, clock: systemClock, logger });

if (!config.isVercel) {
  const server = app.listen(config.port, () => {
    logger.info(`Jarvis API listening on http://localhost:${config.port} (${config.appEnv})`);
  });
  const shutdown = () => {
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export default app;
