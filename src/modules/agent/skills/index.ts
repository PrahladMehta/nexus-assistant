import type { ToolCatalogEntry } from '../tools/registry.js';
import { notionSkill } from './notion.skill.js';
import type { AgentSkill } from './types.js';

export type { AgentSkill } from './types.js';

/** Every skill. Add new apps here (e.g. gmailSkill, calendarSkill). */
export const SKILLS: readonly AgentSkill[] = [notionSkill];

/** Skills whose app has tools in this catalog (the catalog only lists usable tools). */
export function activeSkills(
  catalog: Pick<ToolCatalogEntry, 'name'>[],
  skills: readonly AgentSkill[] = SKILLS,
): AgentSkill[] {
  return skills.filter((s) =>
    catalog.some((t) => s.toolPrefixes.some((prefix) => t.name.startsWith(prefix))),
  );
}

/** The "## Skills" section of the planner prompt (empty when no skill applies). */
export function skillsSection(catalog: Pick<ToolCatalogEntry, 'name'>[]): string[] {
  const skills = activeSkills(catalog);
  if (!skills.length) return [];
  return [
    '',
    '## Skills',
    'Playbooks for the apps you can use. Follow them whenever you plan steps with that app. They never override the security rules.',
    ...skills.flatMap((s) => ['', `## Skill: ${s.title}`, s.instructions]),
  ];
}
