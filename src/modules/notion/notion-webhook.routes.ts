import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { AppError, UnauthenticatedError, ValidationError } from '../../core/errors/app-error.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendOk } from '../../core/http/response.js';
import type { Logger } from '../../core/logging/logger.js';
import type { AuditService } from '../audit/audit.service.js';

const Verification = z.object({ verification_token: z.string().min(10).max(500) });
const NotionEvent = z.object({
  id: z.string(),
  type: z.string(),
  timestamp: z.string().optional(),
  workspace_id: z.string().optional(),
  entity: z.object({ id: z.string(), type: z.string() }).optional(),
});

/** `X-Notion-Signature: sha256=<hex HMAC-SHA256(rawBody, verificationToken)>` */
export function notionSignature(rawBody: string, token: string): string {
  return `sha256=${createHmac('sha256', token).update(rawBody).digest('hex')}`;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * POST /api/webhooks/notion — Notion integration webhooks (mounted with the raw body).
 *
 * 1. Subscription setup: Notion POSTs `{ verification_token }`. The token is logged (in full
 *    only in local development) so it can be pasted into Notion's "Verify subscription"
 *    dialog, then set as NOTION_WEBHOOK_VERIFICATION_TOKEN.
 * 2. Events: each request must carry a valid X-Notion-Signature (HMAC of the raw body with
 *    that token); otherwise it is rejected and audited.
 */
export function notionWebhookRoutes(deps: {
  verificationToken: string | undefined;
  revealTokenInLogs: boolean;
  logger: Logger;
  audit: AuditService;
}): Router {
  const router = Router();

  router.post('/notion', express.raw({ type: () => true, limit: '256kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ValidationError('Webhook body is not JSON');
    }

    const verification = Verification.safeParse(json);
    if (verification.success && Object.keys(json as object).length === 1) {
      const token = verification.data.verification_token;
      deps.logger.warn(
        deps.revealTokenInLogs
          ? { notionVerificationToken: `${token}` }
          : { notionVerificationTokenPrefix: `${token.slice(0, 10)}…` },
        'Notion webhook verification token received — paste it into Notion and set NOTION_WEBHOOK_VERIFICATION_TOKEN',
      );
      await deps.audit.record(
        {
          userId: null,
          actorType: 'system',
          actorId: 'notion',
          action: 'webhook.notion_verification_received',
        },
        requestContext(req),
      );
      sendOk(req, res, { received: true });
      return;
    }

    if (!deps.verificationToken) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'Notion webhooks are not configured (NOTION_WEBHOOK_VERIFICATION_TOKEN)',
      );
    }
    const signature = req.get('x-notion-signature') ?? '';
    if (!safeEqual(signature, notionSignature(raw, deps.verificationToken))) {
      await deps.audit.record(
        {
          userId: null,
          actorType: 'system',
          actorId: 'notion',
          action: 'webhook.signature_invalid',
          metadata: { source: 'notion' },
        },
        requestContext(req),
      );
      throw new UnauthenticatedError('Invalid Notion webhook signature');
    }

    const event = NotionEvent.safeParse(json);
    if (!event.success) throw new ValidationError('Unrecognised Notion event');
    deps.logger.info(
      { notionEvent: { id: event.data.id, type: event.data.type, entity: event.data.entity } },
      'Notion webhook event received',
    );
    await deps.audit.record(
      {
        userId: null,
        actorType: 'system',
        actorId: 'notion',
        action: 'webhook.notion_event',
        resourceType: event.data.entity?.type,
        resourceId: event.data.entity?.id,
        metadata: {
          eventId: event.data.id,
          type: event.data.type,
          workspaceId: event.data.workspace_id ?? null,
        },
      },
      requestContext(req),
    );
    sendOk(req, res, { received: true });
  });

  return router;
}
