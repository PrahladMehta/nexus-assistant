import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { AppError, ValidationError } from '../../core/errors/app-error.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendOk } from '../../core/http/response.js';
import { parseBody } from '../../core/http/validate.js';
import { authOf } from '../auth/auth.middleware.js';
import { ToolError } from '../agent/tools/types.js';
import {
  IntegrationNotConnectedError,
  type IntegrationsService,
} from '../integrations/integrations.service.js';
import type { NotionService } from './notion.service.js';

const FolderBody = z.strictObject({
  /** A Notion page URL or id. */
  page: z.string().trim().min(1).max(2000),
});

/** Agent-facing ToolErrors → HTTP errors for the settings UI. */
async function http<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    if (err.code === 'INTEGRATION_NOT_CONNECTED') throw new IntegrationNotConnectedError('Notion');
    if (err.kind !== 'non_retryable')
      throw new AppError('SERVICE_UNAVAILABLE', 'Notion is not responding right now. Try again.');
    throw new ValidationError(err.message, [{ path: 'page', message: err.message }]);
  }
}

/**
 * /api/notion — choosing the Jarvis folder: the one Notion page (and its contents) Jarvis
 * may read and write for this user.
 */
export function notionRoutes(deps: {
  notion: NotionService;
  integrations: IntegrationsService;
  guards: RequestHandler[];
}): Router {
  const router = Router();
  router.use(...deps.guards);

  /** Pages shared with the connection, to pick a folder from. */
  router.get('/shared-pages', async (req, res) => {
    const pages = await http(() => deps.notion.sharedPages(authOf(req).userId));
    sendOk(req, res, { pages });
  });

  /** Sets the folder after checking the connection can open it. */
  router.put('/folder', async (req, res) => {
    const userId = authOf(req).userId;
    const { page } = parseBody(FolderBody, req);
    const folder = await http(() => deps.notion.describeFolder(userId, page));
    const integration = await deps.integrations.updateSettings(
      userId,
      'notion',
      { rootPage: { id: folder.id, title: folder.title } },
      requestContext(req),
    );
    sendOk(req, res, { folder, integration });
  });

  return router;
}
