import { ChatAnthropic } from '@langchain/anthropic';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { ChatOpenAI } from '@langchain/openai';
import { LangChainProvider } from './providers/langchain.js';
import type { ModelRole } from './types.js';

/** Providers a user can bring their own API key for. */
export const BYOK_PROVIDERS = ['anthropic', 'openai', 'gemini'] as const;
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

export interface ByokProviderInfo {
  id: ByokProvider;
  label: string;
  /** Where the user creates a key. */
  keyUrl: string;
  defaults: Record<ModelRole, string>;
}

/** Defaults the user can override per key (planner = reasoning, fast = summaries). */
export const BYOK_CATALOG: Record<ByokProvider, ByokProviderInfo> = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    keyUrl: 'https://platform.claude.com/settings/keys',
    defaults: { planner: 'claude-opus-5-5', fast: 'claude-haiku-5-5' },
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    defaults: { planner: 'gpt-5.6-sol', fast: 'gpt-5.6-luna' },
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    keyUrl: 'https://aistudio.google.com/apikey',
    defaults: { planner: 'gemini-3.5-flash', fast: 'gemini-3.5-flash-lite' },
  },
};

/** Claude: planning needs judgement; the fast role (summaries, extraction) does not. */
const CLAUDE_EFFORT: Record<ModelRole, 'low' | 'medium'> = { planner: 'medium', fast: 'low' };
/** Claude models that accept server-side refusal fallbacks. */
const CLAUDE_FALLBACK_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
]);

/**
 * A LangChain-backed provider using the user's key. Each chat model has its own retries
 * off: the LLM client already retries with backoff and enforces timeouts.
 */
export function byokProvider(
  provider: ByokProvider,
  apiKey: string,
  /** Transport override (tests). Gemini's LangChain adapter does not accept one. */
  fetchFn?: typeof fetch,
): LangChainProvider {
  switch (provider) {
    case 'anthropic':
      return new LangChainProvider('anthropic', (model, role) => {
        const fallback = CLAUDE_FALLBACK_MODELS.has(model);
        return new ChatAnthropic({
          model,
          apiKey,
          // Thinking tokens count against max_tokens; leave room for the answer.
          maxTokens: 16_000,
          outputConfig: { effort: CLAUDE_EFFORT[role] },
          maxRetries: 0,
          clientOptions: { maxRetries: 0, ...(fetchFn ? { fetch: fetchFn } : {}) },
          // On a safety decline, the API re-runs the request on a suitable model.
          ...(fallback
            ? {
                betas: ['server-side-fallback-2026-07-01'],
                invocationKwargs: { fallbacks: 'default' },
              }
            : {}),
        });
      });
    case 'openai':
      return new LangChainProvider(
        'openai',
        (model) =>
          new ChatOpenAI({
            model,
            apiKey,
            maxRetries: 0,
            configuration: { maxRetries: 0, ...(fetchFn ? { fetch: fetchFn } : {}) },
          }),
      );
    case 'gemini':
      return new LangChainProvider(
        'gemini',
        (model) => new ChatGoogleGenerativeAI({ model, apiKey, maxRetries: 0 }),
      );
  }
}

/**
 * Checks a key and model names without spending tokens: looks each model up on the
 * provider's models endpoint. Returns a user-facing problem, or null when all is well.
 */
export async function verifyByokKey(
  provider: ByokProvider,
  apiKey: string,
  models: string[],
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string | null> {
  const label = BYOK_CATALOG[provider].label;
  for (const model of [...new Set(models)]) {
    const id = encodeURIComponent(model);
    const [url, headers]: [string, Record<string, string>] =
      provider === 'anthropic'
        ? [
            `https://api.anthropic.com/v1/models/${id}`,
            { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
          ]
        : provider === 'openai'
          ? [`https://api.openai.com/v1/models/${id}`, { authorization: `Bearer ${apiKey}` }]
          : [
              `https://generativelanguage.googleapis.com/v1beta/models/${id}`,
              { 'x-goog-api-key': apiKey },
            ];
    let res: Response;
    try {
      res = await fetchFn(url, { headers, signal: signal ?? AbortSignal.timeout(15_000) });
    } catch {
      return `Could not reach ${label} to check the key. Try again in a moment.`;
    }
    if (res.status === 401 || res.status === 403) return `${label} rejected this API key.`;
    if (res.status === 404 || res.status === 400)
      return `${label} has no model "${model}" available for this key.`;
    if (res.status === 429) return `${label} is rate limiting this key; try again shortly.`;
    if (!res.ok) return `${label} returned an error (${res.status}) while checking the key.`;
  }
  return null;
}
