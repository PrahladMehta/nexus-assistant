import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs } from '../../src/db/schema/index.js';
import { notionSignature } from '../../src/modules/notion/notion-webhook.routes.js';
import { createTestContext } from '../helpers/test-app.js';

const TOKEN = 'secret_test_verification_token_123';
const ctx = createTestContext((config) => {
  config.integrations = { ...config.integrations, notionWebhookToken: TOKEN };
});
const unconfigured = createTestContext();
beforeEach(() => ctx.reset());
afterAll(async () => {
  await ctx.close();
  await unconfigured.close();
});

const post = (body: string, signature?: string, app = ctx.app) => {
  const req = request(app).post('/api/webhooks/notion').set('Content-Type', 'application/json');
  if (signature) req.set('X-Notion-Signature', signature);
  return req.send(body);
};

const event = JSON.stringify({
  id: 'evt-1',
  type: 'page.content_updated',
  timestamp: '2026-12-02T10:00:00.000Z',
  workspace_id: 'ws-1',
  entity: { id: 'page-1', type: 'page' },
});

describe('POST /api/webhooks/notion', () => {
  it('accepts the subscription verification token (even before it is configured)', async () => {
    const res = await post(
      JSON.stringify({ verification_token: 'secret_abc123456789' }),
      undefined,
      unconfigured.app,
    );
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ received: true });
  });

  it('accepts correctly signed events and audits them', async () => {
    const res = await post(event, notionSignature(event, TOKEN));
    expect(res.status).toBe(200);
    const [row] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'webhook.notion_event'));
    expect(row).toMatchObject({
      resourceType: 'page',
      resourceId: 'page-1',
      metadata: { type: 'page.content_updated' },
    });
  });

  it('rejects missing, wrong and tampered signatures', async () => {
    expect((await post(event)).status).toBe(401);
    expect((await post(event, notionSignature(event, 'wrong-token'))).status).toBe(401);
    const tampered = event.replace('page-1', 'page-2');
    expect((await post(tampered, notionSignature(event, TOKEN))).status).toBe(401);
  });

  it('refuses events when no verification token is configured', async () => {
    expect((await post(event, notionSignature(event, TOKEN), unconfigured.app)).status).toBe(503);
  });
});
