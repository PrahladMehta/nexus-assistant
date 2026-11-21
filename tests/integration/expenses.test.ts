import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, expenses } from '../../src/db/schema/index.js';
import { bearer, createTestContext, registerUser } from '../helpers/test-app.js';

const ctx = createTestContext();
let token: string;
let userId: string;
beforeEach(async () => {
  await ctx.reset();
  ctx.clock.set('2026-01-31T20:00:00Z'); // already Feb 1, 01:30 in India
  ({ token, userId } = await registerUser(ctx.app, { timezone: 'Asia/Kolkata' }));
});
afterAll(() => ctx.close());

const api = () => ({
  post: (body: object, headers: Record<string, string> = {}) =>
    request(ctx.app).post('/api/expenses').set(bearer(token)).set(headers).send(body),
  get: (path = '') => request(ctx.app).get(`/api/expenses${path}`).set(bearer(token)),
  patch: (id: string, body: object) =>
    request(ctx.app).patch(`/api/expenses/${id}`).set(bearer(token)).send(body),
  del: (id: string) => request(ctx.app).delete(`/api/expenses/${id}`).set(bearer(token)),
});

async function add(body: object) {
  const res = await api().post(body);
  expect(res.status).toBe(201);
  return res.body.data.expense;
}

describe('expenses API', () => {
  it('creates an expense with defaults from user settings and the local date', async () => {
    const e = await add({ amount: 450, description: 'Lunch' });
    expect(e).toMatchObject({
      amount: '450.00',
      currency: 'INR',
      category: { slug: 'other' },
      spentOn: '2026-02-01',
      spentAt: '2026-01-31T20:00:00.000Z',
      source: 'api',
      tags: [],
    });
    expect((await api().get(`/${e.id}`)).body.data.expense.id).toBe(e.id);
  });

  it('accepts a local date, explicit time, category by name and tags', async () => {
    const byDate = await add({
      amount: '1,299.5',
      description: 'Shoes',
      category: 'Shopping',
      date: '2026-01-20',
      tags: ['Gift'],
    });
    expect(byDate).toMatchObject({
      amount: '1299.50',
      category: { slug: 'shopping' },
      spentOn: '2026-01-20',
      tags: ['gift'],
    });
    expect(byDate.spentAt).toBe('2026-01-20T06:30:00.000Z'); // local noon in IST

    const exact = await add({
      amount: 80,
      description: 'Auto',
      category: 'transport',
      spentAt: '2026-01-31T23:30:00-05:00',
    });
    expect(exact.spentOn).toBe('2026-02-01'); // 04:30Z → 10:00 IST on Feb 1
  });

  it('is idempotent with an Idempotency-Key', async () => {
    const first = await api().post(
      { amount: 100, description: 'Coffee' },
      { 'Idempotency-Key': 'expense-key-001' },
    );
    const second = await api().post(
      { amount: 100, description: 'Coffee' },
      { 'Idempotency-Key': 'expense-key-001' },
    );
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data.expense.id).toBe(first.body.data.expense.id);
    expect(await ctx.db.select().from(expenses)).toHaveLength(1);
  });

  it('validates amounts per currency, categories and dates', async () => {
    expect((await api().post({ amount: '12.345', description: 'x' })).status).toBe(400);
    const jpy = await api().post({ amount: 1200.5, currency: 'JPY', description: 'x' });
    expect(jpy.status).toBe(400);
    expect(jpy.body.error.message).toMatch(/JPY amounts allow at most 0/);
    const cat = await api().post({ amount: 10, description: 'x', category: 'pets' });
    expect(cat.status).toBe(400);
    expect(cat.body.error.details[0].message).toMatch(/food, .*groceries/);
    expect((await api().post({ amount: 10, description: 'x', date: '2026-03-01' })).status).toBe(
      400,
    );
    expect((await api().post({ amount: 10, description: 'x', date: '2026-02-30' })).status).toBe(
      400,
    );
    expect((await api().post({ amount: -1, description: 'x' })).status).toBe(400);
    expect((await api().post({ amount: 10 })).status).toBe(400);
  });

  it('lists newest first with period, category, amount and text filters plus pagination', async () => {
    await add({
      amount: 100,
      description: 'Old groceries',
      category: 'groceries',
      date: '2026-01-10',
    });
    await add({
      amount: 250,
      description: 'Uber to airport',
      merchant: 'Uber',
      category: 'transport',
      date: '2026-02-01',
    });
    await add({ amount: 40, description: 'Tea', category: 'food', date: '2026-02-01' });
    await add({
      amount: 900,
      description: 'Dinner',
      merchant: 'Taj',
      category: 'food',
      date: '2026-01-31',
    });

    const thisMonth = await api().get('?period=this_month');
    expect(thisMonth.body.data.map((e: { description: string }) => e.description).sort()).toEqual([
      'Tea',
      'Uber to airport',
    ]);
    expect(thisMonth.body.meta.range).toEqual({ from: '2026-02-01', to: '2026-02-28' });

    expect((await api().get('?category=food')).body.data).toHaveLength(2);
    expect((await api().get('?minAmount=200&maxAmount=900')).body.data).toHaveLength(2);
    expect((await api().get('?q=uber')).body.data[0].merchant).toBe('Uber');
    expect((await api().get('?q=TAJ')).body.data[0].description).toBe('Dinner');
    expect((await api().get('?q=100%25')).body.data).toEqual([]); // wildcard is literal

    const page1 = await api().get('?limit=3');
    expect(page1.body.data).toHaveLength(3);
    const page2 = await api().get(`?limit=3&cursor=${page1.body.meta.pagination.nextCursor}`);
    expect(page2.body.data.map((e: { description: string }) => e.description)).toEqual([
      'Old groceries',
    ]);

    expect((await api().get('?period=this_month&from=2026-01-01')).status).toBe(400);
  });

  it('updates fields, re-validates currency precision and audits the change', async () => {
    const e = await add({ amount: '12.50', currency: 'USD', description: 'Book' });
    const bad = await api().patch(e.id, { currency: 'JPY' });
    expect(bad.status).toBe(400);

    const res = await api().patch(e.id, { amount: 15, category: 'education', merchant: 'Amazon' });
    expect(res.body.data.expense).toMatchObject({
      amount: '15.00',
      category: { slug: 'education' },
      merchant: 'Amazon',
    });
    const cleared = await api().patch(e.id, { merchant: null });
    expect(cleared.body.data.expense.merchant).toBeNull();

    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'expense.updated'));
    expect(audit!.metadata).toMatchObject({ changes: { amount: { from: '12.50', to: '15.00' } } });
  });

  it('soft-deletes with an audit trail and hides the expense everywhere', async () => {
    const e = await add({ amount: 300, description: 'Mistake' });
    expect((await api().del(e.id)).status).toBe(204);
    expect((await api().get(`/${e.id}`)).status).toBe(404);
    expect((await api().del(e.id)).status).toBe(404);
    expect((await api().get()).body.data).toEqual([]);
    expect((await api().get('/summary')).body.data.summary.currencies).toEqual([]);

    const [row] = await ctx.db.select().from(expenses).where(eq(expenses.id, e.id));
    expect(row!.deletedAt).not.toBeNull();
    const [audit] = await ctx.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'expense.deleted'));
    expect(audit).toMatchObject({
      actorType: 'user',
      resourceId: e.id,
      metadata: { amount: '300.00', description: 'Mistake' },
    });
  });

  it('summarises per currency with exact totals, category shares and daily totals', async () => {
    await add({ amount: '0.10', description: 'a', category: 'food', date: '2026-02-01' });
    await add({ amount: '0.20', description: 'b', category: 'food', date: '2026-02-01' });
    await add({ amount: '99.70', description: 'c', category: 'transport', date: '2026-02-01' });
    await add({
      amount: 20,
      currency: 'USD',
      description: 'd',
      category: 'subscriptions',
      date: '2026-02-01',
    });
    await add({ amount: 5000, description: 'last month', category: 'rent', date: '2026-01-05' });

    const res = await api().get('/summary');
    const { summary } = res.body.data;
    expect(summary).toMatchObject({ from: '2026-02-01', to: '2026-02-28' });
    expect(summary.currencies).toHaveLength(2);
    const inr = summary.currencies[0];
    expect(inr).toMatchObject({ currency: 'INR', total: '100.00', count: 3 });
    expect(inr.byCategory).toEqual([
      { slug: 'transport', name: 'Transport', total: '99.70', count: 1, sharePercent: 99.7 },
      { slug: 'food', name: 'Food & dining', total: '0.30', count: 2, sharePercent: 0.3 },
    ]);
    expect(inr.byDay).toEqual([{ date: '2026-02-01', total: '100.00', count: 3 }]);
    expect(summary.currencies[1]).toMatchObject({ currency: 'USD', total: '20.00' });

    const jan = await api().get('/summary?period=last_month');
    expect(jan.body.data.summary.currencies[0]).toMatchObject({
      currency: 'INR',
      total: '5000.00',
    });
  });

  it('exports CSV with formula protection', async () => {
    await add({ amount: 10, description: '=cmd|calc', merchant: 'Shop, Inc.', date: '2026-02-01' });
    const res = await api().get('/export?period=this_month');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toContain('expenses-this_month.csv');
    const lines = res.text
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(
      'date,amount,currency,category,description,merchant,payment_method,tags,notes,id',
    );
    expect(lines[1]).toMatch(/^2026-02-01,10\.00,INR,Other,'=cmd\|calc,"Shop, Inc\.",,,,/);
  });

  it('streams large exports in batches', async () => {
    const values = Array.from({ length: 1205 }, (_, i) => ({
      userId,
      categoryId: '',
      amount: '1.00',
      currency: 'INR',
      description: `bulk ${i}`,
      spentAt: new Date(Date.UTC(2026, 1, 1, 0, 0, i)),
      spentOn: '2026-02-01',
    }));
    const other = (await api().get('/categories')).body.data.categories.find(
      (c: { slug: string }) => c.slug === 'other',
    );
    await ctx.db.insert(expenses).values(values.map((v) => ({ ...v, categoryId: other.id })));
    const res = await api().get('/export?period=this_month');
    expect(res.text.trim().split('\r\n')).toHaveLength(1206);
  });

  it('manages custom categories', async () => {
    const created = await request(ctx.app)
      .post('/api/expenses/categories')
      .set(bearer(token))
      .send({ name: 'Pets' });
    expect(created.status).toBe(201);
    expect(created.body.data.category).toMatchObject({ slug: 'pets', builtIn: false });
    expect(
      (
        await request(ctx.app)
          .post('/api/expenses/categories')
          .set(bearer(token))
          .send({ name: 'pets' })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(ctx.app)
          .post('/api/expenses/categories')
          .set(bearer(token))
          .send({ name: 'Food' })
      ).status,
    ).toBe(409);
    expect((await add({ amount: 5, description: 'Kibble', category: 'pets' })).category.slug).toBe(
      'pets',
    );

    const other = await registerUser(ctx.app);
    const theirs = await request(ctx.app)
      .post('/api/expenses')
      .set(bearer(other.token))
      .send({ amount: 5, description: 'x', category: 'pets' });
    expect(theirs.status).toBe(400); // custom categories are private
  });

  it("isolates users' expenses", async () => {
    const e = await add({ amount: 10, description: 'mine' });
    const other = await registerUser(ctx.app);
    const as = (path: string) =>
      request(ctx.app).get(`/api/expenses${path}`).set(bearer(other.token));
    expect((await as(`/${e.id}`)).status).toBe(404);
    expect((await as('')).body.data).toEqual([]);
    expect(
      (
        await request(ctx.app)
          .patch(`/api/expenses/${e.id}`)
          .set(bearer(other.token))
          .send({ amount: 1 })
      ).status,
    ).toBe(404);
    expect(
      (await request(ctx.app).delete(`/api/expenses/${e.id}`).set(bearer(other.token))).status,
    ).toBe(404);
  });
});
