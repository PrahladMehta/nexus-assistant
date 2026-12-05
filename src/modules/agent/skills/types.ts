/**
 * A skill is a playbook the planner follows when it works with one app: how to find
 * things, what to read before writing, what the tools cannot do, and how to recover from
 * errors. Skills are prompt text, not code — tools stay the only way to act.
 *
 * Adding an app = one `<app>.skill.ts` file plus a line in ./index.ts.
 */
export interface AgentSkill {
  /** Stable id, e.g. "notion". */
  id: string;
  /** Heading shown to the planner, e.g. "Notion". */
  title: string;
  /**
   * Tool-name prefixes this skill is about (e.g. "notion."). The skill is included only
   * when at least one such tool is in the catalog — i.e. the app is connected.
   */
  toolPrefixes: string[];
  /** The playbook: short, imperative rules, grouped under `###` subheadings. */
  instructions: string;
}
