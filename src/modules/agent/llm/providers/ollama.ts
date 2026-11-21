import { LlmError, fromFetchFailure, fromHttpResponse } from '../errors.js';
import type { LlmProvider, LlmRequest, LlmResponse } from '../types.js';

/** Local models through Ollama's HTTP API (/api/chat, /api/embed). */
export interface OllamaProviderOptions {
  baseUrl: string;
  fetchFn?: typeof fetch;
}

interface OllamaChatResponse {
  model?: string;
  message?: { content?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Reasoning models (e.g. qwen3) may inline <think>…</think>; never surface it. */
function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

export class OllamaProvider implements LlmProvider {
  readonly name = 'ollama';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: OllamaProviderOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  static buildBody(req: LlmRequest & { model: string }): Record<string, unknown> {
    const options: Record<string, unknown> = {};
    if (req.temperature !== undefined) options.temperature = req.temperature;
    if (req.maxOutputTokens !== undefined) options.num_predict = req.maxOutputTokens;
    return {
      model: req.model,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: false,
      ...(req.jsonSchema ? { format: req.jsonSchema } : {}),
      options,
    };
  }

  async generate(req: LlmRequest & { model: string }): Promise<LlmResponse> {
    const data = await this.post<OllamaChatResponse>(
      '/api/chat',
      OllamaProvider.buildBody(req),
      req.signal,
    );
    return {
      text: stripThinking(data.message?.content ?? ''),
      model: data.model ?? req.model,
      finishReason: data.done_reason === 'length' ? 'length' : 'stop',
      usage: { inputTokens: data.prompt_eval_count ?? 0, outputTokens: data.eval_count ?? 0 },
    };
  }

  async embed(
    texts: string[],
    opts: { model: string; dimensions: number; signal: AbortSignal },
  ): Promise<number[][]> {
    const data = await this.post<{ embeddings?: number[][] }>(
      '/api/embed',
      { model: opts.model, input: texts },
      opts.signal,
    );
    const vectors = data.embeddings ?? [];
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== opts.dimensions)) {
      throw new LlmError(
        'invalid_request',
        `Ollama embedding model "${opts.model}" did not return ${opts.dimensions}-dim vectors`,
        {
          provider: this.name,
        },
      );
    }
    return vectors;
  }

  private async post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      const mapped = fromFetchFailure(err, this.name);
      if (mapped.kind === 'unavailable') {
        mapped.message = `Cannot reach Ollama at ${this.baseUrl} — is \`ollama serve\` running?`;
      }
      throw mapped;
    }
    if (res.status === 404) {
      const err = await fromHttpResponse(res, this.name);
      throw new LlmError(
        'invalid_request',
        `${err.message} (is the model pulled? \`ollama pull <model>\`)`,
        err.details,
      );
    }
    if (!res.ok) throw await fromHttpResponse(res, this.name);
    return (await res.json()) as T;
  }
}
