import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { PaginationQuery } from '../../core/http/pagination.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendOk, sendPage } from '../../core/http/response.js';
import { parseBody, parseParams, parseQuery } from '../../core/http/validate.js';
import { ValidationError } from '../../core/errors/app-error.js';
import { authOf } from '../auth/auth.middleware.js';
import { StartRunBody, type AgentService } from './agent.service.js';

const IdParams = z.object({ id: z.uuid() });
const DecisionBody = z.strictObject({ reason: z.string().trim().max(500).optional() });
const ListApprovalsQuery = PaginationQuery.extend({
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'cancelled']).default('pending'),
});
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

const TERMINAL_OR_WAITING = new Set([
  'completed',
  'partially_completed',
  'failed',
  'cancelled',
  'timed_out',
  'awaiting_approval',
]);

export function agentRoutes(deps: {
  agent: AgentService;
  guards: RequestHandler[];
  runRateLimit: RequestHandler;
}): Router {
  const router = Router();
  router.use(...deps.guards);

  /** 200 when the run finished or is waiting for approval; 202 while still in progress (poll GET). */
  router.post('/run', deps.runRateLimit, async (req, res) => {
    const body = parseBody(StartRunBody, req);
    const key = req.get('idempotency-key') ?? null;
    if (key !== null && !IDEMPOTENCY_KEY.test(key)) {
      throw new ValidationError('Invalid Idempotency-Key header', [
        { path: 'headers.idempotency-key', message: '8–128 characters: letters, digits, . _ : -' },
      ]);
    }
    const { run } = await deps.agent.start(authOf(req).userId, body, key, requestContext(req));
    sendOk(req, res, { run }, TERMINAL_OR_WAITING.has(run.status) ? 200 : 202);
  });

  router.get('/runs/:id', async (req, res) => {
    const { id } = parseParams(IdParams, req);
    sendOk(req, res, { run: await deps.agent.get(authOf(req).userId, id) });
  });

  router.get('/runs/:id/trace', async (req, res) => {
    const { id } = parseParams(IdParams, req);
    sendOk(req, res, { trace: await deps.agent.trace(authOf(req).userId, id) });
  });

  router.post('/runs/:id/cancel', async (req, res) => {
    const { id } = parseParams(IdParams, req);
    sendOk(req, res, { run: await deps.agent.cancel(authOf(req).userId, id, requestContext(req)) });
  });

  router.post('/runs/:id/retry', deps.runRateLimit, async (req, res) => {
    const { id } = parseParams(IdParams, req);
    sendOk(req, res, { run: await deps.agent.retry(authOf(req).userId, id, requestContext(req)) });
  });

  return router;
}

export function approvalsRoutes(deps: { agent: AgentService; guards: RequestHandler[] }): Router {
  const router = Router();
  router.use(...deps.guards);

  router.get('/', async (req, res) => {
    const query = parseQuery(ListApprovalsQuery, req);
    const page = await deps.agent.listApprovals(authOf(req).userId, query);
    sendPage(req, res, page.items, { limit: query.limit, nextCursor: page.nextCursor });
  });

  for (const [path, decision] of [
    ['approve', 'approved'],
    ['reject', 'rejected'],
  ] as const) {
    router.post(`/:id/${path}`, async (req, res) => {
      const { id } = parseParams(IdParams, req);
      const body = parseBody(DecisionBody, req);
      sendOk(
        req,
        res,
        await deps.agent.decide(authOf(req).userId, id, decision, body.reason, requestContext(req)),
      );
    });
  }

  return router;
}
