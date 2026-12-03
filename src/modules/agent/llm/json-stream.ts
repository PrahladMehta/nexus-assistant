/**
 * Reads top-level string fields out of a JSON object that is still being generated, so a
 * structured reply's `message` can be streamed before the JSON is complete.
 *
 * `readTopLevelStrings('{"action":"respond","message":"Hel')`
 *   → { action: { value: 'respond', complete: true }, message: { value: 'Hel', complete: false } }
 *
 * Only depth-1 keys are reported (a `message` inside `steps[].args` is ignored). A partial
 * escape sequence at the end is held back until it is complete.
 */
export function readTopLevelStrings(
  text: string,
): Record<string, { value: string; complete: boolean }> {
  const out: Record<string, { value: string; complete: boolean }> = {};
  let depth = 0;
  let i = text.indexOf('{');
  if (i < 0) return out;
  // Inside the top-level object: alternate key → value.
  let expectingKey = false;
  let pendingKey: string | null = null;

  const readString = (start: number): { value: string; end: number; complete: boolean } => {
    let value = '';
    let j = start + 1;
    while (j < text.length) {
      const c = text[j]!;
      if (c === '"') return { value, end: j + 1, complete: true };
      if (c === '\\') {
        const next = text[j + 1];
        if (next === undefined) break;
        if (next === 'u') {
          const hex = text.slice(j + 2, j + 6);
          if (hex.length < 4) break;
          value += String.fromCharCode(parseInt(hex, 16));
          j += 6;
          continue;
        }
        value += { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }[next] ?? next;
        j += 2;
        continue;
      }
      value += c;
      j += 1;
    }
    return { value, end: text.length, complete: false };
  };

  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      const s = readString(i);
      if (depth === 1 && expectingKey) {
        pendingKey = s.complete ? s.value : null;
        expectingKey = false;
      } else if (depth === 1 && pendingKey !== null) {
        out[pendingKey] = { value: s.value, complete: s.complete };
        pendingKey = null;
      }
      if (!s.complete) break;
      i = s.end;
      continue;
    }
    if (c === '{' || c === '[') {
      depth += 1;
      if (depth === 1) expectingKey = true;
      else pendingKey = null; // a non-string value
    } else if (c === '}' || c === ']') {
      depth -= 1;
    } else if (c === ',' && depth === 1) {
      expectingKey = true;
      pendingKey = null;
    } else if (depth === 1 && pendingKey !== null && /[-0-9tfn]/.test(c)) {
      pendingKey = null; // number / true / false / null
    }
    i += 1;
  }
  return out;
}

/**
 * Turns streamed JSON text into appended `message` text. `gate` decides, from the
 * top-level fields seen so far, whether the message may be shown yet (e.g. only when the
 * plan's action is `respond`).
 */
export function messageStreamer(
  onText: (delta: string) => void,
  gate: (fields: Record<string, { value: string; complete: boolean }>) => boolean = () => true,
) {
  let raw = '';
  let emitted = '';
  return {
    push(chunk: string) {
      raw += chunk;
      const fields = readTopLevelStrings(raw);
      const message = fields.message?.value;
      if (!message || !gate(fields) || !message.startsWith(emitted)) return;
      if (message.length > emitted.length) {
        onText(message.slice(emitted.length));
        emitted = message;
      }
    },
    reset() {
      raw = '';
      emitted = '';
    },
    get emitted() {
      return emitted;
    },
  };
}
