import { Router, type RequestHandler } from 'express';
import { parseBody } from '../../core/http/validate.js';
import { sendOk } from '../../core/http/response.js';
import { requestContext } from '../../core/http/request-context.js';
import { authOf } from '../auth/auth.middleware.js';
import type { UsersService } from './users.service.js';
import { UpdateProfileBody } from './users.validation.js';

export function usersRoutes(deps: { users: UsersService; guards: RequestHandler[] }): Router {
  const router = Router();
  router.use(...deps.guards);

  router.get('/me', async (req, res) => {
    sendOk(req, res, { user: await deps.users.getProfile(authOf(req).userId) });
  });

  router.patch('/me', async (req, res) => {
    const body = parseBody(UpdateProfileBody, req);
    sendOk(req, res, {
      user: await deps.users.updateProfile(authOf(req).userId, body, requestContext(req)),
    });
  });

  return router;
}
