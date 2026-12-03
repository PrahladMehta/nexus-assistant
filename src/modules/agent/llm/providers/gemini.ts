import { LlmError, fromFetchFailure, fromHttpResponse } from '../errors.js';
import type { FinishReason, LlmProvider, LlmRequest, LlmResponse } from '../types.js';

/**
 * Google Gemini via the REST API (generativelanguage.googleapis.com).
 * Plain fetch keeps the adapter thin and lets tests inject a fake transport.
 */
export interface GeminiProviderOptions {
  apiKey: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  /**
   * thinkingLevel per model name. Gemini 3 models think by default, which can add
   * several seconds per call; `minimal`/`low` keep latency down. Unlisted = model default.
   */
  thinking?: Record<string, 'minimal' | 'low' | 'medium' | 'high'>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
}

interface GeminiResponse {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
}

const SAFETY_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

/** Answer text without "thought" parts (Gemini's visible reasoning summaries). */
function visibleText(parts: GeminiPart[] | undefined): string {
  return (parts ?? [])
    .filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('');
}

function mapFinishReason(reason: string | undefined): FinishReason {
  if (!reason || reason === 'STOP') return 'stop';
  if (reason === 'MAX_TOKENS') return 'length';
  if (SAFETY_REASONS.has(reason)) return 'safety';
  return 'other';
}

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini';
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: GeminiProviderOptions) {
    if (!opts.apiKey) throw new Error('GeminiProvider requires an API key');
    this.baseUrl = (opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(
      /\/$/,
      '',
    );
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  /** Request body for generateContent — exported for tests. */
  static buildBody(
    req: LlmRequest,
    thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high',
  ): Record<string, unknown> {
    const system = req.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const contents = req.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    const generationConfig: Record<string, unknown> = {};
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = req.maxOutputTokens;
    if (req.jsonSchema) {
      generationConfig.responseMimeType = 'application/json';
      generationConfig.responseJsonSchema = req.jsonSchema;
    }
    if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
    return {
      contents,
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig,
    };
  }

  async generate(req: LlmRequest & { model: string }): Promise<LlmResponse> {
    const body = GeminiProvider.buildBody(req, this.opts.thinking?.[req.model]);
    const model = encodeURIComponent(req.model);
    const data = req.stream
      ? await this.postStream(
          `${this.baseUrl}/models/${model}:streamGenerateContent?alt=sse`,
          body,
          req.signal,
          req.stream.onText,
        )
      : await this.post<GeminiResponse>(
          `${this.baseUrl}/models/${model}:generateContent`,
          body,
          req.signal,
        );

    if (data.promptFeedback?.blockReason) {
      throw new LlmError(
        'content_filtered',
        `Gemini blocked the prompt (${data.promptFeedback.blockReason})`,
        {
          provider: this.name,
        },
      );
    }
    const candidate = data.candidates?.[0];
    if (!candidate)
      throw new LlmError('unknown', 'Gemini returned no candidates', { provider: this.name });

    const usage = data.usageMetadata ?? {};
    return {
      text: visibleText(candidate.content?.parts),
      model: data.modelVersion ?? req.model,
      finishReason: mapFinishReason(candidate.finishReason),
      usage: {
        inputTokens: usage.promptTokenCount ?? 0,
        // Thinking tokens are billed as output.
        outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
      },
    };
  }

  /**
   * streamGenerateContent with SSE framing: each `data:` line is a partial
   * GenerateContentResponse. Text is forwarded as it arrives and merged into one response
   * (usage, finish reason and model come from the last chunk that carries them).
   */
  private async postStream(
    url: string,
    body: unknown,
    signal: AbortSignal,
    onText: (delta: string) => void,
  ): Promise<GeminiResponse> {
    const res = await this.send(url, body, signal, 'text/event-stream');
    if (!res.body)
      throw new LlmError('unknown', 'Gemini stream has no body', { provider: this.name });
    const merged: GeminiResponse = {};
    let text = '';
    let finishReason: string | undefined;
    const handle = (line: string) => {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      const chunk = JSON.parse(payload) as GeminiResponse;
      const delta = visibleText(chunk.candidates?.[0]?.content?.parts);
      if (delta) {
        text += delta;
        onText(delta);
      }
      finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
      if (chunk.usageMetadata) merged.usageMetadata = chunk.usageMetadata;
      if (chunk.modelVersion) merged.modelVersion = chunk.modelVersion;
      if (chunk.promptFeedback) merged.promptFeedback = chunk.promptFeedback;
    };
    try {
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(bytes, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, nl).replace(/\r$/, ''));
          buffer = buffer.slice(nl + 1);
        }
      }
      handle(buffer);
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new LlmError('unknown', 'Gemini sent a malformed stream chunk', {
          provider: this.name,
        });
      }
      throw fromFetchFailure(err, this.name);
    }
    merged.candidates = [{ content: { parts: [{ text }] }, finishReason }];
    return merged;
  }

  async embed(
    texts: string[],
    opts: { model: string; dimensions: number; signal: AbortSignal },
  ): Promise<number[][]> {
    const modelPath = `models/${opts.model}`;
    const url = `${this.baseUrl}/${modelPath}:batchEmbedContents`;
    const data = await this.post<{ embeddings?: { values?: number[] }[] }>(
      url,
      {
        requests: texts.map((text) => ({
          model: modelPath,
          content: { parts: [{ text }] },
          outputDimensionality: opts.dimensions,
        })),
      },
      opts.signal,
    );
    const vectors = (data.embeddings ?? []).map((e) => e.values ?? []);
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== opts.dimensions)) {
      throw new LlmError('unknown', 'Gemini returned embeddings of an unexpected shape', {
        provider: this.name,
      });
    }
    return vectors;
  }

  private async post<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
    const res = await this.send(url, body, signal, 'application/json');
    return (await res.json()) as T;
  }

  private async send(
    url: string,
    body: unknown,
    signal: AbortSignal,
    accept: string,
  ): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept,
          'x-goog-api-key': this.opts.apiKey,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw fromFetchFailure(err, this.name);
    }
    if (!res.ok) throw await fromHttpResponse(res, this.name);
    return res;
  }
}
