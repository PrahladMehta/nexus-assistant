import type { z } from 'zod';
import { LlmError } from './errors.js';
import { withSpan } from '../../../core/observability/tracing.js';
import { describeZodIssues, extractJson, toLlmJsonSchema } from './json.js';
import type {
  LlmCallRecord,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  LlmUsage,
  ModelMap,
} from './types.js';

export interface LlmClientOptions {
  /** Per provider call. */
  timeoutMs: number;
  /** Transient-error retries per call (not counting the structured-output repair). */
  maxRetries: number;
  baseBackoffMs: number;
  /** Longer waits are not slept inline — the error surfaces so the caller can defer (Phase 4). */
  maxInlineBackoffMs: number;
  observer?: (record: LlmCallRecord) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface LlmResult<T> {
  value: T;
  usage: LlmUsage;
  model: string;
  /** Provider calls made, including retries and repair. */
  calls: number;
}

export type ClientRequest = Omit<LlmRequest, 'signal' | 'jsonSchema'> & { signal?: AbortSignal };

export const DEFAULT_LLM_CLIENT_OPTIONS: LlmClientOptions = {
  timeoutMs: 60_000,
  maxRetries: 2,
  baseBackoffMs: 500,
  maxInlineBackoffMs: 5_000,
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new LlmError('aborted', 'LLM call aborted'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LlmError('aborted', 'LLM call aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const addUsage = (a: LlmUsage, b: LlmUsage): LlmUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
});

/**
 * Provider-independent behaviour lives here, once: timeouts, cancellation, retry with
 * backoff, structured output (JSON Schema → parse → Zod validate → one repair attempt),
 * usage accounting and call records for tracing.
 */
export class LlmClient {
  private readonly opts: LlmClientOptions;

  constructor(
    readonly provider: LlmProvider,
    private readonly models: ModelMap,
    opts: Partial<LlmClientOptions> = {},
  ) {
    this.opts = { ...DEFAULT_LLM_CLIENT_OPTIONS, ...opts };
  }

  modelFor(role: LlmRequest['modelRole']): string {
    return this.models[role];
  }

  async generateText(req: ClientRequest): Promise<LlmResult<string>> {
    const res = await this.callWithRetry(req, undefined);
    if (res.response.finishReason === 'safety') {
      throw new LlmError('content_filtered', 'The model declined to answer (safety filter)', {
        provider: this.provider.name,
      });
    }
    return {
      value: res.response.text,
      usage: res.usage,
      model: res.response.model,
      calls: res.calls,
    };
  }

  async generateStructured<S extends z.ZodType>(
    schema: S,
    req: ClientRequest,
  ): Promise<LlmResult<z.output<S>>> {
    const jsonSchema = toLlmJsonSchema(schema);
    let usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
    let calls = 0;
    let messages: LlmMessage[] = req.messages;

    for (let pass = 0; pass < 2; pass += 1) {
      if (pass > 0) req.stream?.onRestart(); // the repair call's output replaces the first
      const res = await this.callWithRetry({ ...req, messages }, jsonSchema);
      usage = addUsage(usage, res.usage);
      calls += res.calls;
      const { response } = res;
      if (response.finishReason === 'safety') {
        throw new LlmError('content_filtered', 'The model declined to answer (safety filter)', {
          provider: this.provider.name,
        });
      }

      let problem: string;
      try {
        const parsed = schema.safeParse(extractJson(response.text));
        if (parsed.success) return { value: parsed.data, usage, model: response.model, calls };
        problem = `The JSON did not match the required schema:\n${describeZodIssues(parsed.error)}`;
      } catch {
        problem =
          response.finishReason === 'length'
            ? 'The reply was cut off before the JSON was complete. Be more concise.'
            : 'The reply was not valid JSON.';
      }

      // One repair attempt: show the model its output and what was wrong with it.
      messages = [
        ...req.messages,
        { role: 'assistant', content: response.text.slice(0, 8_000) },
        {
          role: 'user',
          content: `${problem}\nReply again with only a single JSON value that matches the schema. No prose, no code fences.`,
        },
      ];
    }
    throw new LlmError(
      'invalid_output',
      'Model output failed schema validation after a repair attempt',
      {
        provider: this.provider.name,
      },
    );
  }

  private async callWithRetry(
    req: ClientRequest,
    jsonSchema: LlmRequest['jsonSchema'],
  ): Promise<{ response: LlmResponse; usage: LlmUsage; calls: number }> {
    const model = this.modelFor(req.modelRole);
    const callerSignal = req.signal ?? new AbortController().signal;
    const sleep = this.opts.sleep ?? defaultSleep;
    const random = this.opts.random ?? Math.random;

    for (let attempt = 1; ; attempt += 1) {
      // Anything streamed by an earlier attempt is void.
      if (attempt > 1) req.stream?.onRestart();
      if (callerSignal.aborted)
        throw new LlmError('aborted', 'LLM call aborted', { provider: this.provider.name });

      const started = Date.now();
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), this.opts.timeoutMs);
      const signal = AbortSignal.any([callerSignal, timeout.signal]);
      const record = (r: Partial<LlmCallRecord>) =>
        this.opts.observer?.({
          provider: this.provider.name,
          model,
          modelRole: req.modelRole,
          structured: Boolean(jsonSchema),
          attempt,
          latencyMs: Date.now() - started,
          usage: null,
          finishReason: null,
          error: null,
          ...r,
        });

      try {
        const response = await withSpan(
          'llm.generate',
          {
            'llm.provider': this.provider.name,
            'llm.model': model,
            'llm.role': req.modelRole,
            'llm.attempt': attempt,
          },
          async (span) => {
            const r = await this.provider.generate({
              modelRole: req.modelRole,
              messages: req.messages,
              jsonSchema,
              temperature: req.temperature,
              maxOutputTokens: req.maxOutputTokens,
              signal,
              model,
              stream: req.stream,
            });
            span.setAttributes({
              'llm.input_tokens': r.usage.inputTokens,
              'llm.output_tokens': r.usage.outputTokens,
            });
            return r;
          },
        );
        record({ usage: response.usage, finishReason: response.finishReason });
        return { response, usage: response.usage, calls: attempt };
      } catch (raw) {
        let err =
          raw instanceof LlmError
            ? raw
            : new LlmError('unknown', (raw as Error)?.message ?? 'LLM error', {}, { cause: raw });
        if (callerSignal.aborted) {
          err = new LlmError(
            'aborted',
            'LLM call aborted',
            { provider: this.provider.name },
            { cause: raw },
          );
        } else if (timeout.signal.aborted) {
          err = new LlmError(
            'timeout',
            `LLM call exceeded ${this.opts.timeoutMs} ms`,
            { provider: this.provider.name },
            { cause: raw },
          );
        }
        record({ error: { kind: err.kind, message: err.message } });

        if (!err.retryable || attempt > this.opts.maxRetries) throw err;
        const backoff = this.opts.baseBackoffMs * 2 ** (attempt - 1) * (0.8 + random() * 0.4);
        const delay = err.details.retryAfterMs ?? backoff;
        if (delay > this.opts.maxInlineBackoffMs) throw err;
        await sleep(delay, callerSignal);
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
