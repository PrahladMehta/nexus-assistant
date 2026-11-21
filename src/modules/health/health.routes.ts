import { Router } from 'express';
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { sendError, sendOk } from '../../core/http/response.js';

const DB_CHECK_TIMEOUT_MS = 3_000;

export function healthRoutes(deps: { db: Database }): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const started = Date.now();
    try {
      await Promise.race([
        deps.db.execute(sql`select 1`),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('db check timed out')), DB_CHECK_TIMEOUT_MS).unref(),
        ),
      ]);
      res.setHeader('Cache-Control', 'no-store');
      sendOk(req, res, {
        status: 'ok',
        checks: { database: { status: 'ok', latencyMs: Date.now() - started } },
      });
    } catch (err) {
      req.log?.warn({ err }, 'health check failed');
      res.setHeader('Cache-Control', 'no-store');
      sendError(req, res, 503, 'SERVICE_UNAVAILABLE', 'Database unavailable');
    }
  });

  return router;
}
