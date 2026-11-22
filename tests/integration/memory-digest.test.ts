import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { conversations, memories, messages, scheduledJobs } from '../../src/db/schema/index.js';
import { chunkText } from '../../src/modules/memory/memory.service.js';
import { nextDigestTime } from '../../src/modules/digest/digest.service.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';
import { bowEmbedder } from '../helpers/bow-embedder.js';

let embedderDown = false;
const embedder = bowEmbedder({ fail: () => embedderDown });
const ctxBow = createTestContext(undefined, { embedder });
let token: string;
let userId: string;
const sys = { requestId: 't', ip: null, userAgent: null };

beforeEach(async () => {
  embedderDown = false;
  await ctxBow.reset();
  ctxBow.clock.set('2026-02-10T04:30:00Z'); // Tue 10:00 IST
  ({ token, userId } = await registerUser(ctxBow.app, { timezone: 'Asia/Kolkata' }));
});
afterAll(() => ctxBow.close());

const api = () => ctxBow.app;

describe('memories', () => {
  it('stores, lists, updates and deletes memories via the API', async () => {
    const created = await request(api())
      .post('/api/memories')
      .set(bearer(token))
      .send({ content: 'Prefers aisle seats on flights', kind: 'preference' });
    expect(created.status).toBe(201);
    const id = created.body.data.memory.id;
    expect(created.body.data.memory).toMatchObject({
      kind: 'preference',
      source: 'explicit',
      pinned: false,
    });

    const list = await request(api()).get('/api/memories').set(bearer(token));
    expect(list.body.data).toHaveLength(1);
    const patched = await request(api())
      .patch(`/api/memories/${id}`)
      .set(bearer(token))
      .send({ pinned: true, content: 'Prefers window seats on flights' });
    expect(patched.body.data.memory).toMatchObject({
      pinned: true,
      content: 'Prefers window seats on flights',
    });

    expect((await request(api()).delete(`/api/memories/${id}`).set(bearer(token))).status).toBe(
      204,
    );
    expect((await request(api()).get('/api/memories').set(bearer(token))).body.data).toEqual([]);
    const [row] = await ctxBow.db.select().from(memories).where(eq(memories.id, id));
    expect(row).toMatchObject({ embedding: null });
    expect(row!.deletedAt).not.toBeNull();
  });

  it('merges a restated fact instead of duplicating it', async () => {
    const svc = ctxBow.services.memory;
    const a = await svc.remember(
      userId,
      { content: 'Allergic to peanuts.', kind: 'fact', source: 'inferred' },
      sys,
    );
    const b = await svc.remember(
      userId,
      { content: 'allergic to peanuts', kind: 'fact', source: 'explicit' },
      sys,
    );
    expect(b.created).toBe(false);
    expect(b.memory.id).toBe(a.memory.id);
    expect(b.memory.source).toBe('explicit');
  });

  it('retrieves semantically relevant memories plus pinned ones', async () => {
    const svc = ctxBow.services.memory;
    await svc.remember(
      userId,
      { content: 'Prefers aisle seats on flights', kind: 'preference', source: 'explicit' },
      sys,
    );
    await svc.remember(
      userId,
      { content: 'Wife is called Priya', kind: 'person', source: 'explicit' },
      sys,
    );
    await svc.remember(
      userId,
      { content: 'Vegetarian, no eggs', kind: 'fact', source: 'explicit' },
      sys,
    );
    await svc.remember(
      userId,
      { content: 'Always reply in English', kind: 'instruction', source: 'explicit', pinned: true },
      sys,
    );

    const relevant = await svc.relevant(userId, 'book flights to Goa with aisle seats', 2);
    expect(relevant.map((m) => m.content)).toContain('Prefers aisle seats on flights');
    expect(relevant.map((m) => m.content)).toContain('Always reply in English'); // pinned
    expect(relevant.map((m) => m.content)).not.toContain('Vegetarian, no eggs');
  });

  it('saves without a vector when embeddings fail, falls back to text search, and backfills later', async () => {
    embedderDown = true;
    const { memory } = await ctxBow.services.memory.remember(
      userId,
      { content: 'Gym on Mondays', kind: 'fact', source: 'explicit' },
      sys,
    );
    const found = await ctxBow.services.memory.search(userId, 'monday gym schedule', 5);
    expect(found.map((m) => m.id)).toEqual([memory.id]);

    embedderDown = false;
    const report = await ctxBow.services.reconciler.run();
    expect(report.extensions.memoryEmbeddings).toBe(1);
    const [row] = await ctxBow.db.select().from(memories).where(eq(memories.id, memory.id));
    expect(row!.embeddingModel).toBe('test-bow');
  });

  it('isolates users', async () => {
    const { memory } = await ctxBow.services.memory.remember(
      userId,
      { content: 'Secret project Falcon', kind: 'fact', source: 'explicit' },
      sys,
    );
    const other = await registerUser(ctxBow.app);
    expect(await ctxBow.services.memory.search(other.userId, 'project Falcon', 5)).toEqual([]);
    expect(
      (await request(api()).delete(`/api/memories/${memory.id}`).set(bearer(other.token))).status,
    ).toBe(404);
  });
});

describe('knowledge', () => {
  it('chunks long text with overlap and indexes/searches it per user', async () => {
    const long = Array.from(
      { length: 40 },
      (_, i) => `Sentence ${i} about the river project budget.`,
    ).join(' ');
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 1500)).toBe(true);

    const k = ctxBow.services.knowledge;
    await k.index(userId, {
      sourceType: 'url',
      sourceId: 'https://a.example/park',
      title: 'Park news',
      text: 'City approves new park on the old rail yard.',
    });
    await k.index(userId, {
      sourceType: 'url',
      sourceId: 'https://a.example/tax',
      title: 'Tax',
      text: 'Income tax filing deadline is July.',
    });
    const hits = await k.search(userId, 'new park rail yard', 3);
    expect(hits[0]).toMatchObject({ title: 'Park news', sourceUrl: null });
    expect(hits.map((h) => h.title)).not.toContain('Tax');

    // Re-indexing a source replaces its chunks.
    await k.index(userId, {
      sourceType: 'url',
      sourceId: 'https://a.example/park',
      title: 'Park news',
      text: 'Updated: park opening delayed.',
    });
    expect(
      (await k.search(userId, 'park opening delayed', 5)).filter(
        (h) => h.sourceId === 'https://a.example/park',
      ),
    ).toHaveLength(1);

    const other = await registerUser(ctxBow.app);
    expect(await k.search(other.userId, 'park', 5)).toEqual([]);
  });
});

describe('daily digest', () => {
  it('computes the next local send time (DST-safe)', () => {
    expect(
      nextDigestTime(new Date('2026-02-10T04:30:00Z'), 'Asia/Kolkata', '08:00').toISOString(),
    ).toBe('2026-02-11T02:30:00.000Z');
    expect(
      nextDigestTime(new Date('2026-02-10T01:00:00Z'), 'Asia/Kolkata', '08:00').toISOString(),
    ).toBe('2026-02-10T02:30:00.000Z');
    // New York springs forward on 2026-03-08: 08:00 is still 08:00 local.
    expect(
      nextDigestTime(new Date('2026-03-07T14:00:00Z'), 'America/New_York', '08:00').toISOString(),
    ).toBe('2026-03-08T12:00:00.000Z');
  });

  it('builds a digest from reminders and spending, noting missing integrations', async () => {
    await ctxBow.services.reminders.create(
      userId,
      { title: 'Call the bank', dueAt: '2026-02-10T17:00:00+05:30' },
      {},
    );
    await ctxBow.services.expenses.create(
      userId,
      { amount: 1200, category: 'groceries', description: 'Veg', date: '2026-02-05' },
      { source: 'api' },
    );
    const res = await request(api()).get('/api/digest/preview').set(bearer(token));
    const { digest } = res.body.data;
    expect(digest.date).toBe('2026-02-10');
    const section = (t: string) => digest.sections.find((s: { title: string }) => s.title === t);
    expect(section('Calendar').note).toMatch(/Connect Google/);
    expect(section('Reminders').lines).toEqual(['17:00 — Call the bank']);
    expect(section('Spending this month').lines[0]).toBe(
      'INR 1200.00 across 1 expense (most on Groceries: 1200.00)',
    );
    expect(digest.text).toContain("Good morning! Here's your day — Tuesday 10 February");
  });

  it('enabling the digest schedules it; it is delivered once per day and recurs', async () => {
    const res = await request(api())
      .patch('/api/settings')
      .set(bearer(token))
      .send({ digestEnabled: true, digestLocalTime: '08:00' });
    expect(res.status).toBe(200);
    const [job] = await ctxBow.db
      .select()
      .from(scheduledJobs)
      .where(eq(scheduledJobs.dedupeKey, `digest:${userId}`));
    expect(job).toMatchObject({ jobType: 'digest.daily', status: 'scheduled' });
    expect(job!.runAt.toISOString()).toBe('2026-02-11T02:30:00.000Z');

    ctxBow.clock.set('2026-02-11T02:30:00Z');
    for (const e of await ctxBow.db.query.outboxEvents.findMany())
      await ctxBow.services.processor.process(e.id);
    await ctxBow.services.digest.deliver(userId); // duplicate delivery the same day
    const [conv] = await ctxBow.db
      .select()
      .from(conversations)
      .where(and(eq(conversations.userId, userId), eq(conversations.kind, 'digest')));
    const msgs = await ctxBow.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conv!.id));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.contentJson).toEqual({ digestDate: '2026-02-11' });

    const [next] = await ctxBow.db
      .select()
      .from(scheduledJobs)
      .where(eq(scheduledJobs.dedupeKey, `digest:${userId}`));
    expect(next).toMatchObject({ status: 'scheduled', version: 2 });
    expect(next!.runAt.toISOString()).toBe('2026-02-12T02:30:00.000Z');

    await request(api()).patch('/api/settings').set(bearer(token)).send({ digestEnabled: false });
    const [disabled] = await ctxBow.db
      .select()
      .from(scheduledJobs)
      .where(eq(scheduledJobs.dedupeKey, `digest:${userId}`));
    expect(disabled!.status).toBe('cancelled');
  });

  it('rejects the email channel without Google', async () => {
    const res = await request(api())
      .patch('/api/settings')
      .set(bearer(token))
      .send({ digestChannels: ['in_app', 'email'] });
    expect(res.status).toBe(400);
  });
});
