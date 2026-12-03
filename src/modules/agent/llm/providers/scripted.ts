import type { LlmError } from '../errors.js';
import type { LlmProvider, LlmRequest, LlmResponse } from '../types.js';

/**
 * Deterministic provider for tests: replays queued steps in order and records every
 * request so tests can assert on prompts.
 */
export type ScriptedStep =
  | { text: string; finishReason?: LlmResponse['finishReason'] }
  | { json: unknown }
  | { error: LlmError }
  | { hang: true }
  | ((req: LlmRequest & { model: string }) => ScriptedStep);

export class ScriptedProvider implements LlmProvider {
  readonly name = 'scripted';
  readonly requests: (LlmRequest & { model: string })[] = [];
  private readonly queue: ScriptedStep[] = [];

  constructor(steps: ScriptedStep[] = []) {
    this.queue.push(...steps);
  }

  enqueue(...steps: ScriptedStep[]): this {
    this.queue.push(...steps);
    return this;
  }

  /** Clears queued steps and recorded requests (between tests). */
  reset(): void {
    this.queue.length = 0;
    this.requests.length = 0;
  }

  get remaining(): number {
    return this.queue.length;
  }

  async generate(req: LlmRequest & { model: string }): Promise<LlmResponse> {
    this.requests.push(req);
    const queued = this.queue.shift();
    if (!queued) {
      throw new Error(
        `ScriptedProvider: no scripted response left for request #${this.requests.length} ` +
          `(last message: ${JSON.stringify(req.messages.at(-1)?.content.slice(0, 120))})`,
      );
    }
    const step = resolveStep(queued, req);

    if ('hang' in step) {
      return new Promise((_, reject) => {
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (req.signal.aborted) return fail();
        req.signal.addEventListener('abort', fail, { once: true });
      });
    }
    if ('error' in step) throw step.error;
    const text = 'json' in step ? JSON.stringify(step.json) : step.text;
    // Streaming requests get the text in small chunks, like a real provider.
    if (req.stream)
      for (let i = 0; i < text.length; i += 7) req.stream.onText(text.slice(i, i + 7));
    return {
      text,
      model: req.model,
      finishReason: 'finishReason' in step && step.finishReason ? step.finishReason : 'stop',
      usage: {
        inputTokens: Math.ceil(JSON.stringify(req.messages).length / 4),
        outputTokens: Math.ceil(text.length / 4),
      },
    };
  }

  async embed(texts: string[], opts: { dimensions: number }): Promise<number[][]> {
    // Deterministic pseudo-embeddings: stable per text, unit length.
    return texts.map((t) => {
      const v = Array.from({ length: opts.dimensions }, (_, i) => Math.sin((hash(t) + i) * 0.7));
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

type StaticStep = Exclude<ScriptedStep, (req: LlmRequest & { model: string }) => ScriptedStep>;

function resolveStep(step: ScriptedStep, req: LlmRequest & { model: string }): StaticStep {
  let current = step;
  while (typeof current === 'function') current = current(req);
  return current;
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}
