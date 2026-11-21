import { z } from 'zod';
import type { JsonSchema } from './types.js';

/**
 * Converts a Zod schema to the JSON Schema sent to providers. Uses the *input* side
 * (what the model must produce, before transforms/defaults) and drops `$schema`,
 * which some providers reject.
 */
export function toLlmJsonSchema(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as JsonSchema;
  delete json.$schema;
  return json;
}

/**
 * Extracts a JSON value from model text. Models sometimes wrap JSON in ```json fences
 * or add a sentence around it despite instructions.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }
  const start = trimmed.search(/[[{]/);
  const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
  if (start !== -1 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }
  throw new SyntaxError('No JSON value found in model output');
}

export function describeZodIssues(error: z.ZodError, max = 10): string {
  return error.issues
    .slice(0, max)
    .map((i) => `- ${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('\n');
}
