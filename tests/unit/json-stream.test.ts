import { describe, expect, it } from 'vitest';
import { messageStreamer, readTopLevelStrings } from '../../src/modules/agent/llm/json-stream.js';

describe('readTopLevelStrings', () => {
  it('reads complete and partial top-level string fields', () => {
    expect(readTopLevelStrings('{"action":"respond","message":"Hel')).toEqual({
      action: { value: 'respond', complete: true },
      message: { value: 'Hel', complete: false },
    });
  });

  it('ignores nested keys and non-string values', () => {
    const json = '{"n": 3, "ok": true, "steps":[{"args":{"message":"nested"}}], "message": "top"}';
    expect(readTopLevelStrings(json).message).toEqual({ value: 'top', complete: true });
    expect(readTopLevelStrings(json).n).toBeUndefined();
  });

  it('decodes escapes and holds back an incomplete one', () => {
    expect(readTopLevelStrings('{"message":"a\\"b\\nc\\u00e9').message?.value).toBe('a"b\ncé');
    expect(readTopLevelStrings('{"message":"ab\\').message?.value).toBe('ab');
    expect(readTopLevelStrings('{"message":"ab\\u00').message?.value).toBe('ab');
  });
});

describe('messageStreamer', () => {
  const run = (chunks: string[], gate?: Parameters<typeof messageStreamer>[1]) => {
    const out: string[] = [];
    const s = messageStreamer((d) => out.push(d), gate);
    for (const c of chunks) s.push(c);
    return out;
  };

  it('emits only the new part of the message as chunks arrive', () => {
    expect(run(['{"mess', 'age":"Hel', 'lo wor', 'ld","claims":[]}'])).toEqual([
      'Hel',
      'lo wor',
      'ld',
    ]);
  });

  it('holds the message until the gate opens, then releases it', () => {
    const gate = (f: Record<string, { value: string; complete: boolean }>) =>
      f.action?.complete === true && f.action.value === 'respond';
    expect(run(['{"message":"Hi there","act', 'ion":"respond"}'], gate)).toEqual(['Hi there']);
    expect(run(['{"action":"execute","message":"Working on it"}'], gate)).toEqual([]);
  });
});
