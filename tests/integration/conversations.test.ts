import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { ConversationsService } from '../../src/modules/conversations/conversations.service.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';

const ctx = createTestContext();
const service = () => new ConversationsService(ctx.db, ctx.clock);
beforeEach(() => ctx.reset());
afterAll(() => ctx.close());

async function createConversation(token: string, title?: string) {
  const res = await request(ctx.app)
    .post('/api/conversations')
    .set(bearer(token))
    .send(title ? { title } : {});
  expect(res.status).toBe(201);
  return res.body.data.conversation as { id: string; title: string | null; lastMessageAt: string };
}

describe('conversations API', () => {
  it('creates and fetches a conversation', async () => {
    const { token } = await registerUser(ctx.app);
    const conv = await createConversation(token, '  Groceries  ');
    expect(conv.title).toBe('Groceries');

    const res = await request(ctx.app).get(`/api/conversations/${conv.id}`).set(bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.data.conversation).toMatchObject({
      id: conv.id,
      kind: 'chat',
      archivedAt: null,
    });
  });

  it("returns 404 for another user's conversation and 400 for a malformed id", async () => {
    const a = await registerUser(ctx.app);
    const b = await registerUser(ctx.app);
    const conv = await createConversation(a.token);

    expect(
      (await request(ctx.app).get(`/api/conversations/${conv.id}`).set(bearer(b.token))).status,
    ).toBe(404);
    expect(
      (await request(ctx.app).get(`/api/conversations/${conv.id}/messages`).set(bearer(b.token)))
        .status,
    ).toBe(404);
    expect(
      (await request(ctx.app).get('/api/conversations/not-a-uuid').set(bearer(a.token))).status,
    ).toBe(400);
  });

  it('lists conversations by most recent activity with cursor pagination', async () => {
    const { token, userId } = await registerUser(ctx.app);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ctx.clock.advance(1000);
      ids.push((await createConversation(token, `c${i}`)).id);
    }
    // New activity moves c1 to the top.
    ctx.clock.advance(1000);
    await service().appendMessage(userId, ids[1]!, { role: 'user', content: 'bump' });

    const page1 = await request(ctx.app).get('/api/conversations?limit=2').set(bearer(token));
    expect(page1.body.data.map((c: { title: string }) => c.title)).toEqual(['c1', 'c4']);
    const cursor = page1.body.meta.pagination.nextCursor;
    expect(cursor).toBeTruthy();

    const page2 = await request(ctx.app)
      .get(`/api/conversations?limit=2&cursor=${cursor}`)
      .set(bearer(token));
    expect(page2.body.data.map((c: { title: string }) => c.title)).toEqual(['c3', 'c2']);
    const page3 = await request(ctx.app)
      .get(`/api/conversations?limit=2&cursor=${page2.body.meta.pagination.nextCursor}`)
      .set(bearer(token));
    expect(page3.body.data.map((c: { title: string }) => c.title)).toEqual(['c0']);
    expect(page3.body.meta.pagination.nextCursor).toBeNull();

    const bad = await request(ctx.app).get('/api/conversations?cursor=garbage').set(bearer(token));
    expect(bad.status).toBe(400);
  });

  it("only lists the caller's conversations", async () => {
    const a = await registerUser(ctx.app);
    const b = await registerUser(ctx.app);
    await createConversation(a.token, 'mine');
    const res = await request(ctx.app).get('/api/conversations').set(bearer(b.token));
    expect(res.body.data).toEqual([]);
  });
});

describe('messages', () => {
  it('pages messages newest-first by default and oldest-first on request, in insertion order', async () => {
    const { token, userId } = await registerUser(ctx.app);
    const conv = await createConversation(token);
    // Same timestamp for all: ordering must still follow insertion (seq), not time.
    for (let i = 1; i <= 5; i += 1) {
      await service().appendMessage(userId, conv.id, {
        role: i % 2 ? 'user' : 'assistant',
        content: `m${i}`,
      });
    }

    const desc1 = await request(ctx.app)
      .get(`/api/conversations/${conv.id}/messages?limit=2`)
      .set(bearer(token));
    expect(desc1.body.data.map((m: { content: string }) => m.content)).toEqual(['m5', 'm4']);
    const desc2 = await request(ctx.app)
      .get(
        `/api/conversations/${conv.id}/messages?limit=2&cursor=${desc1.body.meta.pagination.nextCursor}`,
      )
      .set(bearer(token));
    expect(desc2.body.data.map((m: { content: string }) => m.content)).toEqual(['m3', 'm2']);

    const asc = await request(ctx.app)
      .get(`/api/conversations/${conv.id}/messages?order=asc&limit=10`)
      .set(bearer(token));
    expect(asc.body.data.map((m: { content: string }) => m.content)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
    ]);
    expect(asc.body.data[1]).toMatchObject({
      role: 'assistant',
      conversationId: conv.id,
      agentRunId: null,
    });
  });

  it('appendMessage updates activity time, estimates tokens and rejects oversized content', async () => {
    const { userId } = await registerUser(ctx.app);
    const conv = await service().create(userId, {});
    ctx.clock.advance(60_000);
    await service().appendMessage(userId, conv.id, {
      role: 'user',
      content: 'hello',
      contentJson: { k: 1 },
    });
    const after = await service().get(userId, conv.id);
    expect(new Date(after.lastMessageAt).getTime()).toBe(ctx.clock.now().getTime());

    const history = await service().recentHistory(userId, conv.id, 10);
    expect(history[0]).toMatchObject({ content: 'hello', contentJson: { k: 1 } });
    expect(history[0]!.tokenCount).toBeGreaterThan(0);

    await expect(
      service().appendMessage(userId, conv.id, { role: 'user', content: 'x'.repeat(40_000) }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it("refuses to append to another user's conversation", async () => {
    const a = await registerUser(ctx.app);
    const b = await registerUser(ctx.app);
    const conv = await service().create(a.userId, {});
    await expect(
      service().appendMessage(b.userId, conv.id, { role: 'user', content: 'sneaky' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('serialises concurrent appends to one conversation without losing messages', async () => {
    const { userId } = await registerUser(ctx.app);
    const conv = await service().create(userId, {});
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        service().appendMessage(userId, conv.id, { role: 'user', content: `c${i}` }),
      ),
    );
    expect(await service().recentHistory(userId, conv.id, 50)).toHaveLength(10);
  });

  it('recentHistory returns the latest N in chronological order', async () => {
    const { userId } = await registerUser(ctx.app);
    const conv = await service().create(userId, {});
    for (let i = 1; i <= 6; i += 1)
      await service().appendMessage(userId, conv.id, { role: 'user', content: `h${i}` });
    const recent = await service().recentHistory(userId, conv.id, 3);
    expect(recent.map((m) => m.content)).toEqual(['h4', 'h5', 'h6']);
  });

  it('getOrCreateSystemConversation is stable per kind', async () => {
    const { userId } = await registerUser(ctx.app);
    const first = await service().getOrCreateSystemConversation(userId, 'reminders', 'Reminders');
    const again = await service().getOrCreateSystemConversation(userId, 'reminders', 'Reminders');
    expect(again.id).toBe(first.id);
    expect(first.kind).toBe('reminders');
  });
});
