import type { Config } from '../../config/env.js';
import type { Logger } from '../../core/logging/logger.js';
import type { Database } from '../../db/client.js';
import { UsersRepository } from '../users/users.repository.js';
import type { IntegrationsService } from './integrations.service.js';

const RETRY_MS = 30_000;

/**
 * Personal setup: attaches NOTION_TOKEN / GOOGLE_REFRESH_TOKEN to OWNER_EMAIL's account.
 * If that account does not exist yet, retries every 30 s, so registering it in the UI is
 * enough. Returns a function that stops the retries.
 */
export function startPersonalSetup(deps: {
  config: Config;
  db: Database;
  integrations: IntegrationsService;
  logger: Logger;
}): () => void {
  const personal = deps.config.integrations.personal;
  if (!personal) return () => {};
  let timer: NodeJS.Timeout | null = null;
  let warned = false;

  const attempt = async (): Promise<void> => {
    const owner = await new UsersRepository(deps.db).findByEmail(personal.ownerEmail);
    if (!owner) {
      if (!warned) {
        deps.logger.warn(
          `OWNER_EMAIL ${personal.ownerEmail} has no account yet — register it in the UI; ` +
            'Notion/Google from .env will attach automatically',
        );
        warned = true;
      }
      timer = setTimeout(() => void run(), RETRY_MS);
      timer.unref();
      return;
    }
    const result = await deps.integrations.connectFromEnv(owner.id, {
      notionToken: personal.notionToken,
      notionRootPage: personal.notionRootPage,
      googleRefreshToken: personal.googleRefreshToken,
      notionApiBaseUrl: personal.notionApiBaseUrl,
    });
    deps.logger.info({ integrations: result }, `Personal integrations for ${personal.ownerEmail}`);
  };
  const run = () =>
    attempt().catch((err: unknown) =>
      deps.logger.error({ err }, 'personal integration setup failed'),
    );

  void run();
  return () => {
    if (timer) clearTimeout(timer);
  };
}
