import { describe, expect, it } from 'vitest';
import { InlineDispatcher, QStashDispatcher } from '../../src/modules/jobs/dispatcher.js';
import { FakeClock } from '../../src/core/time/clock.js';
import { loadConfig } from '../../src/config/env.js';
import { HandlerRegistry } from '../../src/modules/jobs/handler-registry.js';
import { systemPingJobType } from '../../src/modules/jobs/system.handlers.js';

const clock = new FakeClock('2026-03-01T12:00:00.000Z');
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('QStashDispatcher', () => {
  it('publishes with a colon-free dedup id, notBefore only for future events, and retries', async () => {
    const published: Record<string, unknown>[] = [];
    const client = {
      publishJSON: async (req: Record<string, unknown>) => {
        published.push(req);
        return { messageId: 'm' };
      },
    };
    const dispatcher = new QStashDispatcher(
      client as never,
      'https://api.example.com/api/webhooks/qstash',
      clock,
    );
    const result = await dispatcher.dispatch([
      { id: id(1), availableAt: clock.now(), dispatchCount: 0 },
      { id: id(2), availableAt: new Date('2026-03-01T13:00:00.000Z'), dispatchCount: 3 },
    ]);
    expect(result).toEqual({ dispatched: [id(1), id(2)], failed: [] });
    expect(published[0]).toEqual({
      url: 'https://api.example.com/api/webhooks/qstash',
      body: { kind: 'event', eventId: id(1) },
      deduplicationId: `evt-${id(1)}-0`,
      retries: 3,
    });
    expect(published[1]).toMatchObject({
      deduplicationId: `evt-${id(2)}-3`,
      notBefore: Date.parse('2026-03-01T13:00:00.000Z') / 1000,
    });
    for (const p of published) expect(p.deduplicationId).not.toMatch(/[:\s]/);
  });

  it('reports partial failures per event', async () => {
    let n = 0;
    const client = {
      publishJSON: async () => {
        n += 1;
        if (n === 2) throw new Error('qstash down');
        return { messageId: 'm' };
      },
    };
    const result = await new QStashDispatcher(
      client as never,
      'https://x/api/webhooks/qstash',
      clock,
    ).dispatch([
      { id: id(1), availableAt: clock.now(), dispatchCount: 0 },
      { id: id(2), availableAt: clock.now(), dispatchCount: 0 },
    ]);
    expect(result).toEqual({ dispatched: [id(1)], failed: [{ id: id(2), error: 'qstash down' }] });
  });
});

describe('InlineDispatcher', () => {
  it('processes due events in-process and leaves future ones for reconciliation', async () => {
    const processed: string[] = [];
    const dispatcher = new InlineDispatcher(clock, () => {});
    dispatcher.attach(async (eventId) => processed.push(eventId));
    await dispatcher.dispatch([
      { id: id(1), availableAt: clock.now(), dispatchCount: 0 },
      { id: id(2), availableAt: new Date(clock.now().getTime() + 60_000), dispatchCount: 0 },
    ]);
    await new Promise((r) => setImmediate(r));
    expect(processed).toEqual([id(1)]);
  });
});

describe('HandlerRegistry', () => {
  it('rejects duplicate registrations', () => {
    const registry = new HandlerRegistry().registerJobType(systemPingJobType);
    expect(() => registry.registerJobType(systemPingJobType)).toThrow(/Duplicate/);
  });
});

describe('jobs config', () => {
  const base = {
    NODE_ENV: 'development',
    APP_ENV: 'local',
    PUBLIC_BASE_URL: 'http://localhost:3000/',
    DATABASE_URL: 'postgres://u:p@localhost/db',
    ENCRYPTION_KEYS: 'v1:dGVzdC1vbmx5LWtleS1ub3QtZm9yLXByb2R1Y3Rpb24=',
  };
  const prod = {
    ...base,
    NODE_ENV: 'production',
    APP_ENV: 'production',
    PUBLIC_BASE_URL: 'https://jarvis.example.com',
    DATABASE_URL: 'postgres://u:p@ep.neon.tech/db',
  };

  it('defaults to the inline dispatcher locally with a closed webhook', () => {
    expect(loadConfig(base).jobs).toEqual({
      dispatcher: 'inline',
      webhookUrl: 'http://localhost:3000/api/webhooks/qstash',
      signingKeys: null,
    });
  });

  it('requires QStash in deployed environments', () => {
    expect(() => loadConfig(prod)).toThrow(/JOB_DISPATCHER must be qstash/);
  });

  it('requires a token and both signing keys for QStash', () => {
    expect(() => loadConfig({ ...prod, JOB_DISPATCHER: 'qstash', QSTASH_TOKEN: 't' })).toThrow(
      /SIGNING_KEY/,
    );
    const jobs = loadConfig({
      ...prod,
      JOB_DISPATCHER: 'qstash',
      QSTASH_TOKEN: 't',
      QSTASH_CURRENT_SIGNING_KEY: 'c',
      QSTASH_NEXT_SIGNING_KEY: 'n',
    }).jobs;
    expect(jobs).toMatchObject({
      dispatcher: 'qstash',
      webhookUrl: 'https://jarvis.example.com/api/webhooks/qstash',
      signingKeys: { current: 'c', next: 'n' },
    });
  });
});
