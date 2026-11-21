import type { z } from 'zod';
import type { EventHandler, JobTypeHandler } from './jobs.types.js';

// Handlers are stored type-erased; each validates its own payload before running.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySchema = z.ZodType<any>;

export class HandlerRegistry {
  private readonly events = new Map<string, EventHandler<AnySchema>>();
  private readonly jobs = new Map<string, JobTypeHandler<AnySchema>>();

  registerEvent<S extends z.ZodType>(handler: EventHandler<S>): this {
    if (this.events.has(handler.eventType)) {
      throw new Error(`Duplicate event handler for "${handler.eventType}"`);
    }
    this.events.set(handler.eventType, handler as unknown as EventHandler<AnySchema>);
    return this;
  }

  registerJobType<S extends z.ZodType>(handler: JobTypeHandler<S>): this {
    if (this.jobs.has(handler.jobType)) throw new Error(`Duplicate job type "${handler.jobType}"`);
    this.jobs.set(handler.jobType, handler as unknown as JobTypeHandler<AnySchema>);
    return this;
  }

  event(eventType: string): EventHandler<AnySchema> | undefined {
    return this.events.get(eventType);
  }

  jobType(jobType: string): JobTypeHandler<AnySchema> | undefined {
    return this.jobs.get(jobType);
  }
}
