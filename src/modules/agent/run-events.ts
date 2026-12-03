import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Live progress of one agent run, for streaming clients (SSE). Emitted from deep inside
 * the runner without threading a callback through every call: the streaming request
 * wraps its drive in `withRunEvents`, and the runner calls `emitRunEvent`.
 * Events are hints for display only — the stored run stays the source of truth.
 */
export type RunEvent =
  | { type: 'step'; key: string; tool: string | null; purpose: string | null; status: string }
  /** More reply text, appended to what was streamed so far. */
  | { type: 'delta'; text: string }
  /** Discard the streamed reply text (a retry or regeneration starts over). */
  | { type: 'reset' };

interface Sink {
  runId: string;
  emit: (event: RunEvent) => void;
}

const storage = new AsyncLocalStorage<Sink>();

export function withRunEvents<T>(
  runId: string,
  emit: (event: RunEvent) => void,
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run({ runId, emit }, fn);
}

/** Emits to the streaming client of `runId`, if there is one in this async context. */
export function emitRunEvent(runId: string, event: RunEvent): void {
  const sink = storage.getStore();
  // Other runs driven inline in the same context (e.g. by the in-process dispatcher)
  // must not leak into this stream.
  if (sink && sink.runId === runId) sink.emit(event);
}

export function hasRunEventSink(runId: string): boolean {
  return storage.getStore()?.runId === runId;
}
