import type { Client } from '@upstash/qstash';
import type { Clock } from '../../core/time/clock.js';
import type { OutboxEventRow } from './jobs.schema.js';

/** "Please process event X (not before T)". Postgres stays the source of truth. */
export interface DispatchItem {
  id: string;
  availableAt: Date;
  dispatchCount: number;
}

export interface DispatchResult {
  dispatched: string[];
  failed: { id: string; error: string }[];
}

export interface Dispatcher {
  readonly name: string;
  dispatch(items: DispatchItem[]): Promise<DispatchResult>;
}

export const toDispatchItem = (row: OutboxEventRow): DispatchItem => ({
  id: row.id,
  availableAt: row.availableAt,
  dispatchCount: row.dispatchCount,
});

export interface WebhookBody {
  kind: 'event';
  eventId: string;
}

/**
 * Publishes to QStash, which calls POST /api/webhooks/qstash. Future events use
 * `notBefore`. The dedup id includes the dispatch count: a lost publish response retried
 * with the same count is deduplicated by QStash, while a deliberate re-dispatch (count+1)
 * is not.
 */
export class QStashDispatcher implements Dispatcher {
  readonly name = 'qstash';

  constructor(
    private readonly client: Pick<Client, 'publishJSON'>,
    private readonly webhookUrl: string,
    private readonly clock: Clock,
  ) {}

  async dispatch(items: DispatchItem[]): Promise<DispatchResult> {
    const nowSec = Math.floor(this.clock.now().getTime() / 1000);
    const results = await Promise.allSettled(
      items.map((item) => {
        const notBefore = Math.ceil(item.availableAt.getTime() / 1000);
        const body: WebhookBody = { kind: 'event', eventId: item.id };
        return this.client.publishJSON({
          url: this.webhookUrl,
          body,
          // QStash rejects ":" and spaces in dedup ids.
          deduplicationId: `evt-${item.id}-${item.dispatchCount}`,
          ...(notBefore > nowSec ? { notBefore } : {}),
          retries: 3,
        });
      }),
    );
    const out: DispatchResult = { dispatched: [], failed: [] };
    results.forEach((r, i) => {
      const id = items[i]!.id;
      if (r.status === 'fulfilled') out.dispatched.push(id);
      else out.failed.push({ id, error: (r.reason as Error)?.message ?? String(r.reason) });
    });
    return out;
  }
}

/**
 * Local development: processes due events in-process right after commit. Future events
 * wait for the reconciliation pass (the dev server runs it periodically). Never used in
 * deployed environments (config enforces QStash there).
 */
export class InlineDispatcher implements Dispatcher {
  readonly name = 'inline';
  private processor: ((id: string) => Promise<unknown>) | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly onError: (err: unknown, id: string) => void,
  ) {}

  attach(processor: (id: string) => Promise<unknown>): void {
    this.processor = processor;
  }

  async dispatch(items: DispatchItem[]): Promise<DispatchResult> {
    const now = this.clock.now().getTime();
    for (const item of items) {
      if (item.availableAt.getTime() > now || !this.processor) continue;
      const process = this.processor;
      setImmediate(() => {
        process(item.id).catch((err: unknown) => this.onError(err, item.id));
      });
    }
    return { dispatched: items.map((i) => i.id), failed: [] };
  }
}

/** Tests: records what would be delivered; the test drives processing explicitly. */
export class RecordingDispatcher implements Dispatcher {
  readonly name = 'recording';
  readonly items: DispatchItem[] = [];
  failNext = 0;

  async dispatch(items: DispatchItem[]): Promise<DispatchResult> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      return {
        dispatched: [],
        failed: items.map((i) => ({ id: i.id, error: 'simulated publish failure' })),
      };
    }
    this.items.push(...items);
    return { dispatched: items.map((i) => i.id), failed: [] };
  }

  takeIds(): string[] {
    return this.items.splice(0).map((i) => i.id);
  }
}
