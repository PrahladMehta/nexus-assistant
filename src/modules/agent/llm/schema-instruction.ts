import type { JsonSchema } from './types.js';

/**
 * Instruction used when the schema is enforced by the LLM client (extract JSON → Zod
 * validate → one repair) rather than by the provider. Works the same on every provider and
 * keeps the reply streamable as plain text.
 */
export function schemaInstruction(schema: JsonSchema): string {
  return (
    'Reply with only a single JSON value that matches this JSON Schema. ' +
    `No prose, no code fences.\n${JSON.stringify(schema)}`
  );
}
