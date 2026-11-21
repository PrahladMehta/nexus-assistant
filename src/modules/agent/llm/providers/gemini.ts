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
  static buildBody(req: LlmRequest): Record<string, unknown> {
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
    return {
      contents,
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig,
    };
  }

  async generate(req: LlmRequest & { model: string }): Promise<LlmResponse> {
    const url = `${this.baseUrl}/models/${encodeURIComponent(req.model)}:generateContent`;
    const data = await this.post<GeminiResponse>(url, GeminiProvider.buildBody(req), req.signal);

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

    const text = (candidate.content?.parts ?? [])
      .filter((p) => !p.thought)
      .map((p) => p.text ?? '')
      .join('');
    const usage = data.usageMetadata ?? {};
    return {
      text,
      model: data.modelVersion ?? req.model,
      finishReason: mapFinishReason(candidate.finishReason),
      usage: {
        inputTokens: usage.promptTokenCount ?? 0,
        // Thinking tokens are billed as output.
        outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
      },
    };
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
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.opts.apiKey },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw fromFetchFailure(err, this.name);
    }
    if (!res.ok) throw await fromHttpResponse(res, this.name);
    return (await res.json()) as T;
  }
}
