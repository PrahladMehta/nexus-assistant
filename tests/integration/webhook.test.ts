import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs } from '../../src/db/schema/index.js';
import { createTestContext } from '../helpers/test-app.js';

const KEYS = { current: 'sig_current_test_key', next: 'sig_next_test_key' };
const ctx = createTestContext((config) => {
  config.jobs = { ...config.jobs, signingKeys: KEYS };
});
const closed = createTestContext(); // no signing keys → webhook disabled
beforeEach(() => ctx.reset());
afterAll(async () => {
  await ctx.close();
  await closed.close();
});

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

/** Produces an Upstash-Signature JWT exactly as QStash does (HS256 over header.payload). */
function sign(body: string, opts: { key?: string; url?: string; expSec?: number } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: 'Upstash',
      sub: opts.url ?? ctx.config.jobs.webhookUrl,
      exp: now + (opts.expSec ?? 300),
      nbf: now - 1,
      iat: now - 1,
      jti: randomUUID(),
      body: b64url(createHash('sha256').update(body).digest()),
    }),
  );
  const signature = createHmac('sha256', opts.key ?? KEYS.current)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${signature}`;
}

async function enqueuePing() {
  const events = await ctx.db.transaction((tx) =>
    ctx.services.outbox.enqueue(tx, [
      { eventType: 'system.ping', payload: {}, idempotencyKey: randomUUID() },
    ]),
  );
  return events[0]!;
}

const post = (body: string, signature?: string, app = ctx.app) => {
  const req = request(app).post('/api/webhooks/qstash').set('Content-Type', 'application/json');
  if (signature) req.set('Upstash-Signature', signature);
  return req.send(body);
};

describe('POST /api/webhooks/qstash', () => {
  it('processes a correctly signed event delivery', async () => {
    const event = await enqueuePing();
    const body = JSON.stringify({ kind: 'event', eventId: event.id });
    const res = await post(body, sign(body));
    expect(res.status).toBe(200);
    expect(res.body.data.result).toEqual({ status: 'completed' });

    // Redelivery of the same message is harmless.
    const again = await post(body, sign(body));
    expect(again.body.data.result).toEqual({ status: 'skipped', reason: 'already_completed' });
  });

  it('accepts the next signing key (rotation)', async () => {
    const event = await enqueuePing();
    const body = JSON.stringify({ kind: 'event', eventId: event.id });
    expect((await post(body, sign(body, { key: KEYS.next }))).status).toBe(200);
  });

  it('rejects missing, forged, expired, wrong-URL and body-tampered signatures', async () => {
    const event = await enqueuePing();
    const body = JSON.stringify({ kind: 'event', eventId: event.id });

    expect((await post(body)).status).toBe(401);
    expect((await post(body, sign(body, { key: 'attacker-key' }))).status).toBe(401);
    expect((await post(body, sign(body, { expSec: -60 }))).status).toBe(401);
    expect(
      (await post(body, sign(body, { url: 'https://evil.example/api/webhooks/qstash' }))).status,
    ).toBe(401);
    const tampered = JSON.stringify({ kind: 'reconcile' });
    expect((await post(tampered, sign(body))).status).toBe(401);

    const audits = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'webhook.signature_invalid'));
    expect(audits.length).toBe(4); // the missing-signature case is rejected before verification
    // Nothing was processed.
    const check = await ctx.services.processor.process(event.id);
    expect(check).toEqual({ status: 'completed' });
  });

  it('runs reconciliation on a signed schedule tick', async () => {
    const body = JSON.stringify({ kind: 'reconcile' });
    const res = await post(body, sign(body));
    expect(res.status).toBe(200);
    expect(res.body.data.report).toMatchObject({ redispatched: 0, staleRecovered: 0 });
  });

  it('rejects signed but malformed bodies with 400', async () => {
    const body = JSON.stringify({ kind: 'event', eventId: 'not-a-uuid' });
    expect((await post(body, sign(body))).status).toBe(400);
    const notJson = 'kind=event';
    expect((await post(notJson, sign(notJson))).status).toBe(400);
  });

  it('is not subject to the browser origin check and accepts any content type', async () => {
    const body = JSON.stringify({ kind: 'reconcile' });
    const res = await request(ctx.app)
      .post('/api/webhooks/qstash')
      .set('Content-Type', 'text/plain')
      .set('Origin', 'https://qstash.upstash.io')
      .set('Upstash-Signature', sign(body))
      .send(body);
    expect(res.status).toBe(200);
  });

  it('is closed (503) when signing keys are not configured', async () => {
    const body = JSON.stringify({ kind: 'reconcile' });
    const res = await post(body, sign(body), closed.app);
    expect(res.status).toBe(503);
  });
});
