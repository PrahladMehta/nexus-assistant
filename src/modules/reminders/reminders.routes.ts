import { Router, type RequestHandler } from 'express';
import { ValidationError } from '../../core/errors/app-error.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendCreated, sendOk, sendPage } from '../../core/http/response.js';
import { parseBody, parseParams, parseQuery } from '../../core/http/validate.js';
import { authOf } from '../auth/auth.middleware.js';
import type { RemindersService } from './reminders.service.js';
import {
  CreateReminderBody,
  ListRemindersQuery,
  ReminderIdParams,
  UpdateReminderBody,
} from './reminders.validation.js';

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export function remindersRoutes(deps: {
  reminders: RemindersService;
  guards: RequestHandler[];
}): Router {
  const router = Router();
  const svc = deps.reminders;
  router.use(...deps.guards);

  router.post('/', async (req, res) => {
    const body = parseBody(CreateReminderBody, req);
    const key = req.get('idempotency-key') ?? null;
    if (key !== null && !IDEMPOTENCY_KEY.test(key))
      throw new ValidationError('Invalid Idempotency-Key header');
    const { reminder, created } = await svc.create(authOf(req).userId, body, {
      idempotencyKey: key,
    });
    if (created) sendCreated(req, res, { reminder });
    else sendOk(req, res, { reminder });
  });

  router.get('/', async (req, res) => {
    const query = parseQuery(ListRemindersQuery, req);
    const page = await svc.list(authOf(req).userId, query);
    sendPage(req, res, page.items, { limit: query.limit, nextCursor: page.nextCursor });
  });

  router.get('/:id', async (req, res) => {
    const { id } = parseParams(ReminderIdParams, req);
    sendOk(req, res, { reminder: await svc.get(authOf(req).userId, id) });
  });

  router.patch('/:id', async (req, res) => {
    const { id } = parseParams(ReminderIdParams, req);
    const body = parseBody(UpdateReminderBody, req);
    sendOk(req, res, {
      reminder: await svc.update(authOf(req).userId, id, body, requestContext(req), {
        type: 'user',
      }),
    });
  });

  /** Cancels the reminder (kept for history; returned with status "cancelled"). */
  router.delete('/:id', async (req, res) => {
    const { id } = parseParams(ReminderIdParams, req);
    sendOk(req, res, {
      reminder: await svc.cancel(authOf(req).userId, id, requestContext(req), { type: 'user' }),
    });
  });

  return router;
}
