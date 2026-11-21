import type { z } from 'zod';
import { toLlmJsonSchema } from '../llm/json.js';
import type { JsonSchema } from '../llm/types.js';
import type { AnyTool, ToolDefinition } from './types.js';

const TOOL_NAME = /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;

export interface ToolCatalogEntry {
  name: string;
  description: string;
  risk: string;
  approval: string;
  input: JsonSchema;
}

/** The set of tools the agent may use. Adding a tool never requires harness changes. */
export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();

  register<I extends z.ZodType, O extends z.ZodType>(tool: ToolDefinition<I, O>): this {
    if (!TOOL_NAME.test(tool.name)) {
      throw new Error(
        `Invalid tool name "${tool.name}" (expected namespace.action, e.g. expenses.add)`,
      );
    }
    if (this.tools.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered`);
    if (!tool.description.trim()) throw new Error(`Tool "${tool.name}" needs a description`);
    if (tool.crossesTrustBoundary && tool.sideEffect !== 'external') {
      throw new Error(`Tool "${tool.name}": crossesTrustBoundary requires sideEffect "external"`);
    }
    // Fail at registration, not at plan time, if the schema can't be shown to the model.
    toLlmJsonSchema(tool.input);
    this.tools.set(tool.name, tool as unknown as AnyTool);
    return this;
  }

  get(name: string): AnyTool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): AnyTool[] {
    return [...this.tools.values()];
  }

  /** What the planner sees: names, descriptions, risk, approval mode and input schemas. */
  catalog(filter: (tool: AnyTool) => boolean = () => true): ToolCatalogEntry[] {
    return this.list()
      .filter(filter)
      .map((t) => ({
        name: t.name,
        description: t.description,
        risk: t.risk,
        approval: typeof t.approval === 'string' ? t.approval : 'depends on arguments',
        input: toLlmJsonSchema(t.input),
      }));
  }
}
