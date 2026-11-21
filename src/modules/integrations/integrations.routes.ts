import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requestContext } from '../../core/http/request-context.js';
import { sendNoContent, sendOk } from '../../core/http/response.js';
import { parseBody, parseParams, parseQuery } from '../../core/http/validate.js';
import { authOf } from '../auth/auth.middleware.js';
import type { IntegrationsService } from './integrations.service.js';

const ProviderParams = z.object({ provider: z.enum(['notion', 'google']) });
const ConnectQuery = z.object({
  returnTo: z.string().max(2000).optional(),
  /** "1" = respond with a 302 to the provider instead of JSON (for direct browser navigation). */
  redirect: z.enum(['0', '1']).default('0'),
});
const CallbackQuery = z.object({
  code: z.string().max(2000).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
});
const SettingsBody = z.strictObject({
  defaultParentPageId: z
    .string()
    .regex(
      /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i,
      'Must be a Notion page id',
    )
    .nullable()
    .optional(),
});

export function integrationsRoutes(deps: {
  integrations: IntegrationsService;
  guards: RequestHandler[];
}): Router {
  const router = Router();
  const svc = deps.integrations;
  router.use(...deps.guards);

  router.get('/', async (req, res) => {
    sendOk(req, res, { integrations: await svc.list(authOf(req).userId) });
  });

  router.get('/:provider/connect', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    const query = parseQuery(ConnectQuery, req);
    const result = await svc.startConnect(authOf(req).userId, provider, query.returnTo);
    if (query.redirect === '1') {
      res.redirect(302, result.authorizeUrl);
      return;
    }
    sendOk(req, res, result);
  });

  /**
   * The provider redirects the browser here. The session cookie identifies the user
   * (SameSite=Lax cookies are sent on top-level GET navigations), and the state must
   * have been issued to that same user.
   */
  router.get('/:provider/callback', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    const params = parseQuery(CallbackQuery, req);
    const result = await svc.handleCallback(
      authOf(req).userId,
      provider,
      params,
      requestContext(req),
    );
    if (result.returnTo) {
      const url = new URL(result.returnTo);
      url.searchParams.set('integration', provider);
      url.searchParams.set('status', result.status);
      res.redirect(302, url.toString());
      return;
    }
    sendOk(req, res, result);
  });

  router.patch('/:provider', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    const body = parseBody(SettingsBody, req);
    sendOk(req, res, {
      integration: await svc.updateSettings(
        authOf(req).userId,
        provider,
        body,
        requestContext(req),
      ),
    });
  });

  router.delete('/:provider', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    await svc.disconnect(authOf(req).userId, provider, requestContext(req));
    sendNoContent(res);
  });

  return router;
}
