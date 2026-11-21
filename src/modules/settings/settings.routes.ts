import { Router, type RequestHandler } from 'express';
import { parseBody } from '../../core/http/validate.js';
import { sendOk } from '../../core/http/response.js';
import { requestContext } from '../../core/http/request-context.js';
import { authOf } from '../auth/auth.middleware.js';
import type { SettingsService } from './settings.service.js';
import { PatchSettingsBody } from './settings.validation.js';

export function settingsRoutes(deps: {
  settings: SettingsService;
  guards: RequestHandler[];
}): Router {
  const router = Router();
  router.use(...deps.guards);

  router.get('/', async (req, res) => {
    sendOk(req, res, { settings: await deps.settings.get(authOf(req).userId) });
  });

  router.patch('/', async (req, res) => {
    const body = parseBody(PatchSettingsBody, req);
    sendOk(req, res, {
      settings: await deps.settings.update(authOf(req).userId, body, requestContext(req)),
    });
  });

  return router;
}
