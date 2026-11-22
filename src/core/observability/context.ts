import { AsyncLocalStorage } from 'node:async_hooks';

/** Correlation ids carried through async work (request → agent run → LLM/tool calls). */
export interface ObsContext {
  requestId?: string;
  runId?: string;
  userId?: string;
}

const storage = new AsyncLocalStorage<ObsContext>();

export function currentObs(): ObsContext {
  return storage.getStore() ?? {};
}

/** Runs `fn` with `extra` merged into the current context. */
export function withObs<T>(extra: ObsContext, fn: () => T): T {
  return storage.run({ ...currentObs(), ...extra }, fn);
}

/** Adds fields (e.g. the authenticated user) to the context of the current request. */
export function annotateObs(extra: ObsContext): void {
  const store = storage.getStore();
  if (store) Object.assign(store, extra);
}
