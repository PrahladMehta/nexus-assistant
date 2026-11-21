import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import type { Clock } from '../../core/time/clock.js';
import { workflowRuns } from './jobs.schema.js';
import type { EventHandler, JobTypeHandler } from './jobs.types.js';

/**
 * `system.ping`: an end-to-end probe of the delivery path (outbox → dispatcher →
 * webhook → handler). It records a workflow_run so the round trip is observable.
 */
const PingPayload = z.object({ note: z.string().max(200).optional() });

export function systemPingEventHandler(
  db: Database,
  clock: Clock,
): EventHandler<typeof PingPayload> {
  return {
    eventType: 'system.ping',
    payload: PingPayload,
    handle: async (payload, ctx) => {
      const [run] = await db
        .insert(workflowRuns)
        .values({
          userId: ctx.event.userId,
          workflowType: 'system.ping',
          trigger: 'system',
          input: payload,
          outboxEventId: ctx.event.id,
          startedAt: ctx.now,
        })
        .returning({ id: workflowRuns.id });
      await db
        .update(workflowRuns)
        .set({ status: 'completed', output: { pong: true }, completedAt: clock.now() })
        .where(eq(workflowRuns.id, run!.id));
    },
  };
}

/** Scheduled-job counterpart of system.ping, used to verify scheduling end to end. */
export const systemPingJobType: JobTypeHandler<typeof PingPayload> = {
  jobType: 'system.ping',
  payload: PingPayload,
  run: async (payload) => ({ output: { pong: true, ...payload } }),
};
