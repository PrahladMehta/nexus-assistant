import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { PaginationQuery } from '../../core/http/pagination.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendCreated, sendNoContent, sendOk, sendPage } from '../../core/http/response.js';
import { parseBody, parseParams, parseQuery } from '../../core/http/validate.js';
import { authOf } from '../auth/auth.middleware.js';
import type { MemoryService } from './memory.service.js';

const Kind = z.enum(['preference', 'fact', 'person', 'instruction']);
const IdParams = z.object({ id: z.uuid() });
const ListQuery = PaginationQuery.extend({
  kind: Kind.optional(),
  q: z.string().trim().min(2).max(100).optional(),
});
const CreateBody = z.strictObject({
  content: z.string().trim().min(3).max(500),
  kind: Kind,
  pinned: z.boolean().optional(),
});
const PatchBody = z
  .strictObject({
    content: z.string().trim().min(3).max(500).optional(),
    kind: Kind.optional(),
    pinned: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, 'Provide at least one field');

export function memoryRoutes(deps: { memory: MemoryService; guards: RequestHandler[] }): Router {
  const router = Router();
  router.use(...deps.guards);

  router.get('/', async (req, res) => {
    const query = parseQuery(ListQuery, req);
    const page = await deps.memory.list(authOf(req).userId, query);
    sendPage(req, res, page.items, { limit: query.limit, nextCursor: page.nextCursor });
  });

  router.post('/', async (req, res) => {
    const body = parseBody(CreateBody, req);
    const { memory, created } = await deps.memory.remember(
      authOf(req).userId,
      { ...body, source: 'explicit' },
      requestContext(req),
    );
    if (created) sendCreated(req, res, { memory });
    else sendOk(req, res, { memory });
  });

  router.patch('/:id', async (req, res) => {
    const { id } = parseParams(IdParams, req);
    const body = parseBody(PatchBody, req);
    sendOk(req, res, {
      memory: await deps.memory.update(authOf(req).userId, id, body, requestContext(req)),
    });
  });

  router.delete('/:id', async (req, res) => {
    const { id } = parseParams(IdParams, req);
    await deps.memory.forget(authOf(req).userId, id, requestContext(req), { type: 'user' });
    sendNoContent(res);
  });

  return router;
}
