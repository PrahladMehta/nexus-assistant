import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolRegistry } from '../tools/registry.js';

/** What the planner LLM must return (validated with Zod, then semantically). */
export const PlanSchema = z.object({
  intent: z.string().min(1).max(80).describe('snake_case label for what the user wants'),
  action: z
    .enum(['execute', 'respond', 'clarify'])
    .describe('execute = run tools; respond = answer directly; clarify = ask the user a question'),
  message: z
    .string()
    .max(4000)
    .optional()
    .describe('Required for respond/clarify: the answer or the clarifying question'),
  steps: z
    .array(
      z.object({
        id: z.string().regex(/^s\d{1,2}$/, 'step ids look like s1, s2, …'),
        tool: z.string(),
        purpose: z.string().max(200),
        args: z.record(z.string(), z.unknown()),
        dependsOn: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  replanAfter: z
    .boolean()
    .default(false)
    .describe('true if you must see these results before deciding further steps'),
});
export type Plan = z.output<typeof PlanSchema>;

export interface PlanValidationOptions {
  maxSteps: number;
}

const REF_PATH = /^(s\d{1,2})\.output((?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*)$/;

/** Walks args and yields every `{ "$ref": "sN.output…" }` reference. */
export function collectRefs(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => collectRefs(v, out));
  else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$ref === 'string' && Object.keys(obj).length === 1) out.push(obj.$ref);
    else Object.values(obj).forEach((v) => collectRefs(v, out));
  }
  return out;
}

/** Deterministic checks that the LLM cannot talk its way around. Returns problems (empty = valid). */
export function validatePlan(
  plan: Plan,
  registry: ToolRegistry,
  opts: PlanValidationOptions,
): string[] {
  const problems: string[] = [];
  if (plan.action !== 'execute') {
    if (!plan.message?.trim()) problems.push(`action "${plan.action}" requires a message`);
    if (plan.steps.length) problems.push(`action "${plan.action}" must not include steps`);
    return problems;
  }
  if (plan.steps.length === 0) problems.push('action "execute" requires at least one step');
  if (plan.steps.length > opts.maxSteps)
    problems.push(`too many steps (${plan.steps.length} > ${opts.maxSteps})`);

  const ids = new Set<string>();
  for (const step of plan.steps) {
    if (ids.has(step.id)) problems.push(`duplicate step id ${step.id}`);
    ids.add(step.id);
    if (!registry.has(step.tool)) problems.push(`${step.id}: unknown tool "${step.tool}"`);
  }
  for (const step of plan.steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) problems.push(`${step.id}: depends on unknown step ${dep}`);
      if (dep === step.id) problems.push(`${step.id}: depends on itself`);
    }
    for (const ref of collectRefs(step.args)) {
      const match = REF_PATH.exec(ref);
      if (!match) problems.push(`${step.id}: malformed $ref "${ref}" (use "sN.output.field")`);
      else if (!step.dependsOn.includes(match[1]!)) {
        problems.push(`${step.id}: $ref to ${match[1]} requires listing it in dependsOn`);
      }
    }
  }
  if (!problems.length && hasCycle(plan)) problems.push('steps form a dependency cycle');
  return problems;
}

function hasCycle(plan: Plan): boolean {
  const deps = new Map(plan.steps.map((s) => [s.id, s.dependsOn]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 'done') return false;
    if (state.get(id) === 'visiting') return true;
    state.set(id, 'visiting');
    for (const d of deps.get(id) ?? []) if (visit(d)) return true;
    state.set(id, 'done');
    return false;
  };
  return plan.steps.some((s) => visit(s.id));
}

export class RefResolutionError extends Error {}

/** Replaces `{ "$ref": "s1.output.items[0].id" }` with the referenced value from step outputs. */
export function resolveRefs(value: unknown, outputs: ReadonlyMap<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, outputs));
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$ref === 'string' && Object.keys(obj).length === 1)
      return lookup(obj.$ref, outputs);
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveRefs(v, outputs)]));
  }
  return value;
}

function lookup(ref: string, outputs: ReadonlyMap<string, unknown>): unknown {
  const match = REF_PATH.exec(ref);
  if (!match) throw new RefResolutionError(`Malformed reference "${ref}"`);
  const [, stepKey, path] = match;
  if (!outputs.has(stepKey!))
    throw new RefResolutionError(`Reference "${ref}": step ${stepKey} has no output`);
  let current: unknown = outputs.get(stepKey!);
  for (const segment of path!.match(/\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\]/g) ?? []) {
    if (current === null || current === undefined) break;
    current = segment.startsWith('[')
      ? (current as unknown[])[Number(segment.slice(1, -1))]
      : (current as Record<string, unknown>)[segment.slice(1)];
  }
  if (current === undefined) throw new RefResolutionError(`Reference "${ref}" resolved to nothing`);
  return current;
}

/** Stable JSON (sorted keys) so equal arguments always hash equally. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function hashArgs(args: unknown): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex');
}

export function toolIdempotencyKey(runId: string, planIteration: number, stepKey: string): string {
  return createHash('sha256').update(`${runId}:${planIteration}:${stepKey}`).digest('hex');
}
