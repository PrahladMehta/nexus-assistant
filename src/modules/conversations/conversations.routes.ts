import { Router, type RequestHandler } from 'express';
import { parseBody, parseParams, parseQuery } from '../../core/http/validate.js';
import { sendCreated, sendOk, sendPage } from '../../core/http/response.js';
import { authOf } from '../auth/auth.middleware.js';
import type { ConversationsService } from './conversations.service.js';
import {
  ConversationIdParams,
  CreateConversationBody,
  ListConversationsQuery,
  ListMessagesQuery,
} from './conversations.validation.js';

export function conversationsRoutes(deps: {
  conversations: ConversationsService;
  guards: RequestHandler[];
}): Router {
  const router = Router();
  router.use(...deps.guards);

  router.post('/', async (req, res) => {
    const body = parseBody(CreateConversationBody, req);
    sendCreated(req, res, {
      conversation: await deps.conversations.create(authOf(req).userId, body),
    });
  });

  router.get('/', async (req, res) => {
    const query = parseQuery(ListConversationsQuery, req);
    const page = await deps.conversations.list(authOf(req).userId, query);
    sendPage(req, res, page.items, { limit: query.limit, nextCursor: page.nextCursor });
  });

  router.get('/:id', async (req, res) => {
    const { id } = parseParams(ConversationIdParams, req);
    sendOk(req, res, { conversation: await deps.conversations.get(authOf(req).userId, id) });
  });

  router.get('/:id/messages', async (req, res) => {
    const { id } = parseParams(ConversationIdParams, req);
    const query = parseQuery(ListMessagesQuery, req);
    const page = await deps.conversations.listMessages(authOf(req).userId, id, query);
    sendPage(req, res, page.items, { limit: query.limit, nextCursor: page.nextCursor });
  });

  return router;
}
