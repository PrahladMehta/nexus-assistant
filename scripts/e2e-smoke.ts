/**
 * End-to-end smoke test against a running deployment (local, preview or production).
 *
 *   E2E_BASE_URL=https://<deployment> npm run e2e
 *   E2E_RUN_AGENT=1 also exercises the agent (needs a working LLM provider).
 *
 * Creates a throwaway user (registration must be enabled on the target) and cleans up
 * what it can. Exits non-zero on the first failed check.
 */
import { randomBytes } from 'node:crypto';

const base = (process.env.E2E_BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const runAgent = process.env.E2E_RUN_AGENT === '1';
let token = '';
let passed = 0;

async function call(method: string, path: string, body?: unknown, expected = [200]) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  const json = text
    ? (JSON.parse(text) as { data?: Record<string, unknown>; error?: unknown })
    : {};
  if (!expected.includes(res.status)) {
    throw new Error(
      `${method} ${path} → ${res.status} (expected ${expected.join('/')}): ${text.slice(0, 300)}`,
    );
  }
  // Smoke test reads loosely-typed JSON responses on purpose.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, headers: res.headers, data: json.data as Record<string, any> };
}

async function check(name: string, fn: () => Promise<void>) {
  const started = Date.now();
  await fn();
  passed += 1;
  console.log(`✓ ${name} (${Date.now() - started} ms)`);
}

const email = `e2e-${randomBytes(6).toString('hex')}@example.com`;
const password = `e2e ${randomBytes(12).toString('hex')}`;

try {
  await check('health', async () => {
    const res = await call('GET', '/api/health');
    if (res.data.status !== 'ok') throw new Error('unhealthy');
  });
  await check('register + me', async () => {
    const res = await call(
      'POST',
      '/api/auth/register',
      { email, password, client: 'native', timezone: 'Asia/Kolkata' },
      [201],
    );
    token = res.data.session.token;
    const me = await call('GET', '/api/auth/me');
    if (me.data.user.email !== email) throw new Error('wrong user');
  });
  await check('security headers + no-store', async () => {
    const res = await call('GET', '/api/settings');
    if (res.headers.get('cache-control') !== 'no-store') throw new Error('missing no-store');
    if (res.headers.get('x-content-type-options') !== 'nosniff') throw new Error('missing nosniff');
  });
  await check('unauthenticated access is refused', async () => {
    const saved = token;
    token = '';
    await call('GET', '/api/expenses', undefined, [401]);
    token = saved;
  });
  await check('expenses: create, list, summary, delete', async () => {
    const created = await call(
      'POST',
      '/api/expenses',
      { amount: 250, description: 'E2E lunch', category: 'food' },
      [201],
    );
    const list = await call('GET', '/api/expenses?period=this_month');
    if (!(list.data as unknown as { id: string }[]).some((e) => e.id === created.data.expense.id))
      throw new Error('not listed');
    const summary = await call('GET', '/api/expenses/summary');
    if (summary.data.summary.currencies[0]?.total !== '250.00') throw new Error('bad summary');
    await call('DELETE', `/api/expenses/${created.data.expense.id}`, undefined, [204]);
  });
  await check('reminders: create + cancel', async () => {
    const due = new Date(Date.now() + 3_600_000).toISOString();
    const created = await call(
      'POST',
      '/api/reminders',
      { title: 'E2E reminder', dueAt: due },
      [201],
    );
    await call('DELETE', `/api/reminders/${created.data.reminder.id}`);
  });
  await check('memories + digest preview', async () => {
    const m = await call(
      'POST',
      '/api/memories',
      { content: 'E2E prefers tea', kind: 'preference' },
      [201],
    );
    await call('GET', '/api/digest/preview');
    await call('DELETE', `/api/memories/${m.data.memory.id}`, undefined, [204]);
  });
  if (runAgent) {
    await check('agent run (live LLM)', async () => {
      const res = await call(
        'POST',
        '/api/agent/run',
        { message: 'What time is it in Tokyo right now?' },
        [200, 202],
      );
      if (!['completed', 'queued', 'planning', 'running'].includes(res.data.run.status)) {
        throw new Error(`run ${res.data.run.status}: ${JSON.stringify(res.data.run.error)}`);
      }
      console.log(`  → ${res.data.run.message ?? res.data.run.status}`);
    });
  }
  await check('logout', async () => {
    await call('POST', '/api/auth/logout', undefined, [204]);
    await call('GET', '/api/auth/me', undefined, [401]);
  });
  console.log(`\nAll ${passed} checks passed against ${base}`);
} catch (err) {
  console.error(`\n✗ after ${passed} passing checks: ${(err as Error).message}`);
  process.exit(1);
}
