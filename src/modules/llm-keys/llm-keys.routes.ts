import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { requestContext } from '../../core/http/request-context.js';
import { sendOk } from '../../core/http/response.js';
import { parseBody, parseParams } from '../../core/http/validate.js';
import { authOf } from '../auth/auth.middleware.js';
import { BYOK_PROVIDERS } from '../agent/llm/byok.js';
import type { LlmKeysService } from './llm-keys.service.js';

const ProviderParams = z.object({ provider: z.enum(BYOK_PROVIDERS) });
const ModelName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\w.:/-]+$/, 'Not a model name');
const SaveBody = z.strictObject({
  apiKey: z.string().trim().min(8, 'That does not look like an API key').max(500).optional(),
  plannerModel: ModelName.optional(),
  fastModel: ModelName.optional(),
});

/** /api/llm-keys — the user's own AI provider keys ("bring your own key"). */
export function llmKeysRoutes(deps: { llmKeys: LlmKeysService; guards: RequestHandler[] }): Router {
  const router = Router();
  const svc = deps.llmKeys;
  router.use(...deps.guards);

  router.get('/', async (req, res) => {
    sendOk(req, res, {
      keys: await svc.list(authOf(req).userId),
      providers: svc.catalog(),
      required: svc.required,
    });
  });

  router.put('/:provider', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    const body = parseBody(SaveBody, req);
    const key = await svc.save(authOf(req).userId, provider, body, requestContext(req));
    sendOk(req, res, { key, keys: await svc.list(authOf(req).userId) });
  });

  router.post('/:provider/activate', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    sendOk(req, res, {
      keys: await svc.activate(authOf(req).userId, provider, requestContext(req)),
    });
  });

  router.delete('/:provider', async (req, res) => {
    const { provider } = parseParams(ProviderParams, req);
    sendOk(req, res, { keys: await svc.remove(authOf(req).userId, provider, requestContext(req)) });
  });

  return router;
}
