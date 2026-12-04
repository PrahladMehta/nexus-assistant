import { attachDatabasePool } from '@vercel/functions';
import { loadConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { createLogger } from './core/logging/logger.js';
import { systemClock } from './core/time/clock.js';
import { buildApplication } from './app.js';
import { startPersonalSetup } from './modules/integrations/personal-setup.js';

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

const { app, services } = buildApplication({ config, db, clock: systemClock, logger });

if (!config.isVercel) {
  const server = app.listen(config.port, () => {
    logger.info(`Jarvis API listening on http://localhost:${config.port} (${config.appEnv})`);
  });
  // Local inline mode only: run reconciliation periodically so delayed jobs fire.
  // Deployed environments must use QStash (enforced by config), so there are no in-process timers there.
  const reconcileTimer =
    config.jobs.dispatcher === 'inline'
      ? setInterval(() => {
          services.reconciler
            .run()
            .catch((err: unknown) => logger.error({ err }, 'reconcile failed'));
        }, 30_000)
      : null;
  const stopPersonalSetup = startPersonalSetup({
    config,
    db,
    integrations: services.integrations,
    logger,
  });
  const shutdown = () => {
    if (reconcileTimer) clearInterval(reconcileTimer);
    stopPersonalSetup();
    server.close(() => {
      void pool.end().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export default app;
