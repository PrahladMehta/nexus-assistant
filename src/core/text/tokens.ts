/**
 * Provider-independent token estimate (~4 characters per token for English text,
 * rounded up, plus a small per-message overhead). Used for budgeting context windows;
 * exact counts come back from the provider in `usage`.
 */
const CHARS_PER_TOKEN = 4;
export const MESSAGE_OVERHEAD_TOKENS = 4;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(content: string): number {
  return estimateTokens(content) + MESSAGE_OVERHEAD_TOKENS;
}
