import { estimateMessageTokens } from '../../../core/text/tokens.js';
import type { LlmMessage } from './types.js';

export interface FittedHistory {
  messages: LlmMessage[];
  /** Number of oldest messages that did not fit (candidates for summarisation). */
  dropped: number;
  tokens: number;
}

/**
 * Keeps the newest messages that fit in `budgetTokens`, preserving chronological order.
 * The most recent message is always kept (truncated if it alone exceeds the budget).
 */
export function fitHistory(history: LlmMessage[], budgetTokens: number): FittedHistory {
  const last = history.at(-1);
  if (!last) return { messages: [], dropped: 0, tokens: 0 };

  let newest = last;
  if (estimateMessageTokens(last.content) > budgetTokens) {
    const maxChars = Math.max(0, (budgetTokens - 8) * 4);
    newest = { ...last, content: `${last.content.slice(0, maxChars)}…[truncated]` };
  }
  const kept: LlmMessage[] = [newest];
  let tokens = estimateMessageTokens(newest.content);

  let i = history.length - 2;
  for (; i >= 0; i -= 1) {
    const cost = estimateMessageTokens(history[i]!.content);
    if (tokens + cost > budgetTokens) break;
    kept.push(history[i]!);
    tokens += cost;
  }
  return { messages: kept.reverse(), dropped: i + 1, tokens };
}
