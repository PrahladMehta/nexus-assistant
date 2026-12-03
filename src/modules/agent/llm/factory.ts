import type { LlmConfig } from '../../../config/env.js';
import { LlmClient, type LlmClientOptions } from './client.js';
import { GeminiProvider } from './providers/gemini.js';
import { OllamaProvider } from './providers/ollama.js';
import { ScriptedProvider } from './providers/scripted.js';
import type { LlmProvider } from './types.js';

/**
 * Picks the provider from config. Adding a provider = one file in ./providers,
 * one case here, its env vars in config/env.ts, and passing the conformance suite.
 */
export function createLlmProvider(
  config: LlmConfig,
  deps: { fetchFn?: typeof fetch } = {},
): LlmProvider {
  switch (config.provider) {
    case 'gemini':
      return new GeminiProvider({
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        fetchFn: deps.fetchFn,
        thinking: config.thinking,
      });
    case 'ollama':
      return new OllamaProvider({ baseUrl: config.baseUrl, fetchFn: deps.fetchFn });
    case 'scripted':
      return new ScriptedProvider();
  }
}

export function createLlmClient(
  config: LlmConfig,
  deps: { fetchFn?: typeof fetch; provider?: LlmProvider } & Partial<LlmClientOptions> = {},
): LlmClient {
  const { fetchFn, provider, ...opts } = deps;
  return new LlmClient(provider ?? createLlmProvider(config, { fetchFn }), config.models, {
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    ...opts,
  });
}
