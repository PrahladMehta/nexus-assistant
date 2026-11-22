import type { Config } from '../../config/env.js';
import { GeminiProvider } from '../agent/llm/providers/gemini.js';
import { OllamaProvider } from '../agent/llm/providers/ollama.js';
import { ScriptedProvider } from '../agent/llm/providers/scripted.js';
import { EMBEDDING_DIMENSIONS } from './memory.schema.js';

/** Turns text into 768-dim vectors. Vectors from different models are never compared. */
export interface Embedder {
  readonly model: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

export function createEmbedder(config: Config, fetchFn?: typeof fetch): Embedder {
  const { provider: kind, model } = config.embeddings;
  const provider =
    kind === 'gemini'
      ? (() => {
          if (config.llm.provider !== 'gemini')
            throw new Error(
              'EMBEDDING_PROVIDER=gemini requires GEMINI_API_KEY (LLM_PROVIDER=gemini)',
            );
          return new GeminiProvider({
            apiKey: config.llm.apiKey,
            baseUrl: config.llm.baseUrl,
            fetchFn,
          });
        })()
      : kind === 'scripted'
        ? new ScriptedProvider()
        : new OllamaProvider({
            baseUrl:
              config.llm.provider === 'ollama' ? config.llm.baseUrl : 'http://localhost:11434',
            fetchFn,
          });
  return {
    model,
    embed: async (texts, signal) => {
      if (!texts.length) return [];
      const vectors = await provider.embed!(texts, {
        model,
        dimensions: EMBEDDING_DIMENSIONS,
        signal: signal ?? AbortSignal.timeout(30_000),
      });
      return vectors.map(normalize);
    },
  };
}

/** Unit length so cosine distance behaves the same across providers. */
export function normalize(v: number[]): number[] {
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
