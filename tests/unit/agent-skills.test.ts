import { describe, expect, it } from 'vitest';
import { SKILLS, activeSkills, skillsSection } from '../../src/modules/agent/skills/index.js';
import { buildPlanningMessages } from '../../src/modules/agent/context/context-manager.js';
import { conversationSearchTool, systemTimeTool } from '../../src/modules/agent/tools/builtin.js';
import { calendarTools } from '../../src/modules/calendar/calendar.tools.js';
import { expenseTools } from '../../src/modules/expenses/expenses.tools.js';
import { gmailTools } from '../../src/modules/gmail/gmail.tools.js';
import { memoryTools } from '../../src/modules/memory/memory.tools.js';
import { notionTools, webReadTool } from '../../src/modules/notion/notion.tools.js';
import { reminderTools } from '../../src/modules/reminders/reminders.tools.js';
import type { UserSettings } from '../../src/modules/settings/settings.types.js';

const ALL_TOOLS = new Set(
  [
    systemTimeTool,
    conversationSearchTool,
    webReadTool,
    ...calendarTools,
    ...expenseTools,
    ...gmailTools,
    ...memoryTools,
    ...notionTools,
    ...reminderTools,
  ].map((t) => t.name),
);
const APPS = [...new Set([...ALL_TOOLS].map((n) => n.split('.')[0]!))];
const catalog = (...names: string[]) => names.map((name) => ({ name }));

describe('agent skills', () => {
  it('only names tools that exist (keeps playbooks in step with the tools)', () => {
    const toolLike = new RegExp(`\\b(?:${APPS.join('|')})\\.[a-zA-Z]+\\b`, 'g');
    for (const skill of SKILLS) {
      const mentioned = [...new Set(skill.instructions.match(toolLike) ?? [])];
      expect(mentioned.length).toBeGreaterThan(0);
      for (const name of mentioned)
        expect(ALL_TOOLS, `${skill.id} mentions ${name}`).toContain(name);
    }
  });

  it("refers to the user's shared Notion folder without assuming its name", () => {
    const notion = SKILLS.find((s) => s.id === 'notion')!;
    expect(notion.instructions).not.toMatch(/jarvis folder/i);
    expect(notion.instructions).toContain('folder you gave me access to');
    // Formatting guidance only uses syntax the converter supports.
    expect(notion.instructions).toContain('> 💡');
    expect(notion.instructions).toContain('Tables do NOT work');
  });

  it('has unique ids and prefixes that match real tools', () => {
    expect(new Set(SKILLS.map((s) => s.id)).size).toBe(SKILLS.length);
    for (const skill of SKILLS)
      for (const prefix of skill.toolPrefixes)
        expect(
          [...ALL_TOOLS].some((t) => t.startsWith(prefix)),
          prefix,
        ).toBe(true);
  });

  it('applies a skill only when its app has tools in the catalog', () => {
    expect(activeSkills(catalog('expenses.add', 'web.read'))).toEqual([]);
    expect(activeSkills(catalog('expenses.add', 'notion.searchPages')).map((s) => s.id)).toEqual([
      'notion',
    ]);
    expect(skillsSection(catalog('system.time'))).toEqual([]);
  });

  it('puts the Notion playbook in the planner prompt only when Notion is usable', () => {
    const base = {
      settings: {
        timezone: 'Asia/Kolkata',
        locale: 'en-IN',
        defaultCurrency: 'INR',
      } as UserSettings,
      now: new Date('2026-12-06T09:00:00Z'),
      conversationSummary: null,
      history: [],
      observations: [],
      untrustedTools: new Set<string>(),
      planIteration: 0,
      maxIterations: 5,
      historyBudgetTokens: 1000,
    };
    const toEntry = (t: (typeof notionTools)[number]) => ({
      name: t.name,
      description: t.description,
      risk: 'read',
      approval: 'auto',
      input: {},
    });
    const withNotion = buildPlanningMessages({
      ...base,
      catalog: [...notionTools, ...expenseTools].map(toEntry),
    })[0]!.content;
    expect(withNotion).toContain('## Skill: Notion');
    expect(withNotion).toContain('cannot edit, move or delete anything already on the page');
    // The playbook comes before the catalog, after the security rules.
    expect(withNotion.indexOf('## Security')).toBeLessThan(withNotion.indexOf('## Skill: Notion'));
    expect(withNotion.indexOf('## Skill: Notion')).toBeLessThan(
      withNotion.indexOf('## Tool catalog'),
    );

    const without = buildPlanningMessages({ ...base, catalog: expenseTools.map(toEntry) })[0]!
      .content;
    expect(without).not.toContain('## Skill');
  });
});
