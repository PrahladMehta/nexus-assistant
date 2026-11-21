import express, { Router } from 'express';
import { z } from 'zod';
import { UnauthenticatedError, ValidationError } from '../../core/errors/app-error.js';
import { requestContext } from '../../core/http/request-context.js';
import { sendOk } from '../../core/http/response.js';
import type { AuditService } from '../audit/audit.service.js';
import type { EventProcessor } from './event-processor.js';
import type { ReconciliationService } from './reconciliation.service.js';
import type { WebhookVerifier } from './webhook-verifier.js';

const WebhookBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('event'), eventId: z.uuid() }),
  z.object({ kind: z.literal('reconcile') }),
]);

/**
 * POST /api/webhooks/qstash — mounted BEFORE the JSON body parser: the signature covers
 * the exact raw bytes. Handler failures are recorded on the outbox event (which schedules
 * its own retry), so they still answer 200; only infrastructure errors return 5xx and
 * let QStash retry the delivery.
 */
export function webhooksRoutes(deps: {
  verifier: WebhookVerifier;
  processor: EventProcessor;
  reconciler: ReconciliationService;
  audit: AuditService;
}): Router {
  const router = Router();

  router.post('/qstash', express.raw({ type: () => true, limit: '64kb' }), async (req, res) => {
    const signature = req.get('upstash-signature');
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!signature) throw new UnauthenticatedError('Missing Upstash-Signature header');

    try {
      await deps.verifier.verify({ signature, body: raw });
    } catch (err) {
      if (err instanceof UnauthenticatedError) {
        req.log?.warn('rejected webhook with invalid signature');
        await deps.audit.record(
          {
            userId: null,
            actorType: 'system',
            actorId: 'qstash',
            action: 'webhook.signature_invalid',
          },
          requestContext(req),
        );
      }
      throw err;
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ValidationError('Webhook body is not JSON');
    }
    const parsed = WebhookBody.safeParse(json);
    if (!parsed.success) throw new ValidationError('Unknown webhook body');

    if (parsed.data.kind === 'event') {
      const result = await deps.processor.process(parsed.data.eventId);
      sendOk(req, res, { result });
      return;
    }
    const report = await deps.reconciler.run();
    sendOk(req, res, { report });
  });

  return router;
}
