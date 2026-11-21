import type { Database, DbExecutor } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import type { Logger } from '../../core/logging/logger.js';
import type { OutboxEventRow } from './jobs.schema.js';
import type { NewOutboxEvent } from './jobs.types.js';
import { OutboxRepository } from './outbox.repository.js';
import { toDispatchItem, type Dispatcher } from './dispatcher.js';

/**
 * Transactional outbox. Usage:
 *
 *   const events = await db.transaction(async (tx) => {
 *     await writeBusinessRows(tx);
 *     return outbox.enqueue(tx, [{ eventType, payload, idempotencyKey }]);
 *   });
 *   await outbox.flush(events);   // best-effort; reconciliation covers failures
 */
export class OutboxService {
  constructor(
    private readonly db: Database,
    private readonly dispatcher: Dispatcher,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** Must be called with the caller's transaction so events commit atomically with data. */
  enqueue(tx: DbExecutor, events: NewOutboxEvent[]): Promise<OutboxEventRow[]> {
    return new OutboxRepository(tx).insert(events, this.clock.now());
  }

  /** Hands committed events to the dispatcher. Never throws: failures stay `pending` for reconciliation. */
  async flush(events: OutboxEventRow[]): Promise<void> {
    if (events.length === 0) return;
    try {
      const result = await this.dispatcher.dispatch(events.map(toDispatchItem));
      await new OutboxRepository(this.db).markDispatched(result.dispatched, this.clock.now());
      for (const f of result.failed) {
        this.logger.warn(
          { eventId: f.id, error: f.error },
          'outbox dispatch failed; reconciliation will retry',
        );
      }
    } catch (err) {
      this.logger.warn(
        { err, count: events.length },
        'outbox flush failed; reconciliation will retry',
      );
    }
  }
}
