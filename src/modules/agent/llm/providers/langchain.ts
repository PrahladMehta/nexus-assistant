import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import {
  AIMessageChunk,
  HumanMessage,
  SystemMessage,
  AIMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { LlmError, errorKindForStatus, parseRetryAfterMs } from '../errors.js';
import { schemaInstruction } from '../schema-instruction.js';
import type { FinishReason, LlmProvider, LlmRequest, LlmResponse, ModelRole } from '../types.js';

/** Builds the LangChain chat model for a concrete model name and role. */
export type ChatModelFactory = (model: string, role: ModelRole) => BaseChatModel;

type Block = { type?: string; text?: string };

/** Visible answer text: text blocks only (no thinking), after the last refusal fallback. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks = content as Block[];
  let start = 0;
  blocks.forEach((b, i) => {
    if (b.type === 'fallback') start = i + 1;
  });
  return blocks
    .slice(start)
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
}

const hasFallback = (content: unknown) =>
  Array.isArray(content) && (content as Block[]).some((b) => b.type === 'fallback');

function finishReasonOf(meta: Record<string, unknown>): FinishReason {
  const raw = String(meta.stop_reason ?? meta.finish_reason ?? meta.finishReason ?? '');
  const reason = raw.toLowerCase();
  if (!reason || ['end_turn', 'stop', 'stop_sequence'].includes(reason)) return 'stop';
  if (['max_tokens', 'length'].includes(reason)) return 'length';
  if (
    ['refusal', 'content_filter', 'safety', 'recitation', 'blocklist', 'prohibited_content'].some(
      (r) => reason === r,
    )
  )
    return 'safety';
  return 'other';
}

/** Our vendor-neutral messages → LangChain messages (one system message, first). */
function toMessages(req: LlmRequest): BaseMessage[] {
  const system = req.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .concat(req.jsonSchema ? [schemaInstruction(req.jsonSchema)] : [])
    .join('\n\n');
  return [
    ...(system ? [new SystemMessage(system)] : []),
    ...req.messages
      .filter((m) => m.role !== 'system')
      .map((m) =>
        m.role === 'assistant' ? new AIMessage(m.content) : new HumanMessage(m.content),
      ),
  ];
}

/**
 * One adapter for every provider LangChain supports (Anthropic, OpenAI, Gemini, …).
 * LangChain does the vendor API calls; retries, timeouts, JSON validation/repair and
 * tracing stay in the LLM client, so each chat model is built with its own retries off.
 */
export class LangChainProvider implements LlmProvider {
  private readonly models = new Map<string, BaseChatModel>();

  constructor(
    readonly name: string,
    private readonly factory: ChatModelFactory,
  ) {}

  private chatModel(model: string, role: ModelRole): BaseChatModel {
    const key = `${role}:${model}`;
    let chat = this.models.get(key);
    if (!chat) {
      chat = this.factory(model, role);
      this.models.set(key, chat);
    }
    return chat;
  }

  async generate(req: LlmRequest & { model: string }): Promise<LlmResponse> {
    const chat = this.chatModel(req.model, req.modelRole);
    const messages = toMessages(req);
    let message: AIMessage | AIMessageChunk;
    try {
      if (req.stream) {
        let full: AIMessageChunk | undefined;
        let restarted = false;
        for await (const chunk of await chat.stream(messages, { signal: req.signal })) {
          // A refusal fallback replaces whatever the declined model streamed so far.
          if (!restarted && hasFallback(chunk.content)) {
            restarted = true;
            req.stream.onRestart();
          }
          const delta = textOf(chunk.content);
          if (delta) req.stream.onText(delta);
          full = full ? full.concat(chunk) : chunk;
        }
        message = full ?? new AIMessageChunk('');
      } else {
        message = await chat.invoke(messages, { signal: req.signal });
      }
    } catch (err) {
      throw toLlmError(err, this.name);
    }
    const meta = (message.response_metadata ?? {}) as Record<string, unknown>;
    return {
      text: textOf(message.content),
      model: String(meta.model ?? meta.model_name ?? meta.modelName ?? req.model),
      finishReason: finishReasonOf(meta),
      usage: {
        inputTokens: message.usage_metadata?.input_tokens ?? 0,
        outputTokens: message.usage_metadata?.output_tokens ?? 0,
      },
    };
  }
}

/** Maps whatever a vendor SDK threw (through LangChain) onto our error kinds. */
export function toLlmError(err: unknown, provider: string): LlmError {
  if (err instanceof LlmError) return err;
  const e = (err ?? {}) as {
    name?: string;
    message?: string;
    status?: number;
    statusCode?: number;
    code?: string;
    lc_error_code?: string;
    response?: { status?: number };
    headers?: { get?: (h: string) => string | null } | Record<string, string>;
    error?: { error?: { message?: string } };
  };
  const message = String(e.message ?? 'LLM error').slice(0, 300);
  if (e.name === 'AbortError' || /abort/i.test(e.name ?? '') || /\baborted\b/i.test(message))
    return new LlmError('aborted', `${provider} request aborted`, { provider }, { cause: err });

  const status = e.status ?? e.statusCode ?? e.response?.status;
  if (typeof status === 'number' && status >= 400) {
    const headers = e.headers;
    const retryAfter =
      headers && typeof (headers as { get?: unknown }).get === 'function'
        ? (headers as { get: (h: string) => string | null }).get('retry-after')
        : ((headers as Record<string, string> | undefined)?.['retry-after'] ?? null);
    return new LlmError(
      errorKindForStatus(status),
      `${provider} returned HTTP ${status}: ${message}`,
      { status, retryAfterMs: parseRetryAfterMs(retryAfter), provider },
      { cause: err },
    );
  }
  // LangChain's own classification, when the SDK error carried no status.
  switch (e.lc_error_code) {
    case 'MODEL_AUTHENTICATION':
      return new LlmError('auth', `${provider}: ${message}`, { provider }, { cause: err });
    case 'MODEL_RATE_LIMIT':
      return new LlmError('rate_limited', `${provider}: ${message}`, { provider }, { cause: err });
    case 'MODEL_NOT_FOUND':
      return new LlmError(
        'invalid_request',
        `${provider}: ${message}`,
        { provider },
        { cause: err },
      );
  }
  if (
    /ECONNRESET|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|fetch failed|network/i.test(`${e.code} ${message}`)
  )
    return new LlmError(
      'unavailable',
      `${provider} request failed: ${message}`,
      { provider },
      { cause: err },
    );
  return new LlmError('unknown', `${provider}: ${message}`, { provider }, { cause: err });
}
