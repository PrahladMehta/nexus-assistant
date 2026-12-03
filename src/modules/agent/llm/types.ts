/**
 * Vendor-neutral LLM types. The harness only ever sees these; each provider
 * translates them to and from its own API. See docs/AI_AGENT_DESIGN.md §1a.
 */

export type LlmRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

/** Callers ask for a role; config maps roles to concrete model names per provider. */
export type ModelRole = 'planner' | 'fast';

export type JsonSchema = Record<string, unknown>;

export interface LlmRequest {
  modelRole: ModelRole;
  messages: LlmMessage[];
  /** When set, the provider must constrain output to JSON matching this schema. */
  jsonSchema?: JsonSchema;
  temperature?: number;
  maxOutputTokens?: number;
  signal: AbortSignal;
  /**
   * Streaming: providers that support it call `onText` with each new chunk of raw output
   * as it is generated (others just return the full text). The client calls `onRestart`
   * before a retry or repair call, whose output replaces everything streamed so far.
   */
  stream?: LlmStreamHandlers;
}

export interface LlmStreamHandlers {
  onText(delta: string): void;
  onRestart(): void;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export type FinishReason = 'stop' | 'length' | 'safety' | 'other';

export interface LlmResponse {
  text: string;
  usage: LlmUsage;
  model: string;
  finishReason: FinishReason;
}

/** The only vendor-specific code: one implementation per provider. */
export interface LlmProvider {
  readonly name: string;
  generate(req: LlmRequest & { model: string }): Promise<LlmResponse>;
  embed?(
    texts: string[],
    opts: { model: string; dimensions: number; signal: AbortSignal },
  ): Promise<number[][]>;
}

export type ModelMap = Record<ModelRole, string>;

/** Emitted once per provider call (including retries) — consumed by tracing (Phase 4). */
export interface LlmCallRecord {
  provider: string;
  model: string;
  modelRole: ModelRole;
  structured: boolean;
  attempt: number;
  latencyMs: number;
  usage: LlmUsage | null;
  finishReason: FinishReason | null;
  error: { kind: string; message: string } | null;
}
