import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createTestContext } from '../helpers/test-app.js';

const ctx = createTestContext();
afterAll(() => ctx.close());

describe('chat UI', () => {
  it('serves the page and its assets at the root', async () => {
    const page = await request(ctx.app).get('/');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.text).toContain('<script type="module" src="/app.js">');
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");

    expect((await request(ctx.app).get('/app.js')).status).toBe(200);
    expect((await request(ctx.app).get('/app.css')).status).toBe(200);
  });

  it('leaves API 404s as JSON', async () => {
    const res = await request(ctx.app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toBeDefined();
  });
});
