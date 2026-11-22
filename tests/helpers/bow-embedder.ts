import { createHash } from 'node:crypto';
import type { Embedder } from '../../src/modules/memory/embeddings.js';

const STOP = new Set([
  'the',
  'a',
  'an',
  'i',
  'my',
  'to',
  'of',
  'and',
  'is',
  'for',
  'on',
  'in',
  'what',
  'do',
  'that',
  'like',
  'prefer',
  'prefers',
]);

/**
 * Deterministic bag-of-words embedder for tests: texts sharing words get similar vectors,
 * so semantic retrieval can be asserted without a real model.
 */
export function bowEmbedder(opts: { fail?: () => boolean } = {}): Embedder & { calls: number } {
  const embedder = {
    model: 'test-bow',
    calls: 0,
    embed: async (texts: string[]) => {
      embedder.calls += 1;
      if (opts.fail?.()) throw new Error('embedding service down');
      return texts.map((t) => {
        const v = new Array<number>(768).fill(0);
        for (const word of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
          if (STOP.has(word)) continue;
          const stem = word.replace(/(ing|es|s)$/, '');
          const h = createHash('md5').update(stem).digest();
          v[h.readUInt16BE(0) % 768]! += 1;
        }
        const norm = Math.hypot(...v) || 1;
        return v.map((x) => x / norm);
      });
    },
  };
  return embedder;
}
