import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test } from 'vitest';
import {
  skillClusterHosts,
  skillDir,
  skillDisplayName,
  skillEntryFor,
  skillHostLabel,
} from './skill-scope';

function entry(
  scope: SkillScope,
  path: string,
  fields: Partial<SkillsListEntry> = {},
): SkillsListEntry {
  return { scope, name: 'triage', path, installed: true, hosts: ['agents'], ...fields };
}

describe('skillEntryFor', () => {
  const brain = entry('project', '.agents/skills/triage/SKILL.md');
  const global = entry('global', '.claude/skills/triage/SKILL.md');

  test('the exact scope, name and path match wins', () => {
    const other = entry('project', '.claude/skills/triage/SKILL.md');
    expect(skillEntryFor([global, other, brain], 'project', 'triage', brain.path)).toBe(brain);
  });

  test('a lagging path falls back to the one same-named skill in the requested scope', () => {
    expect(skillEntryFor([global, brain], 'project', 'triage', global.path)).toBe(brain);
  });

  test('a same-named skill in the other scope is never returned', () => {
    expect(skillEntryFor([global], 'project', 'triage', global.path)).toBeUndefined();
    expect(skillEntryFor([brain], 'global', 'triage')).toBeUndefined();
  });
});

test.each([
  ['open-knowledge-pack-software-lifecycle', 'software-lifecycle'],
  ['my-open-knowledge-pack-thing', 'my-open-knowledge-pack-thing'],
])('the skill named %s is shown as %s', (name, shown) => {
  expect(skillDisplayName(name)).toBe(shown);
});

test('a tool is called by the name the rest of the app gives it, and any other folder by its own', () => {
  expect(['opencode', 'copilot', 'agents'].map(skillHostLabel)).toEqual([
    'OpenCode',
    'GitHub Copilot',
    'Agents',
  ]);
});

test.each([
  ['/p/.agents/skills/x/SKILL.md', '/p/.agents/skills/x'],
  ['C:\\p\\.agents\\skills\\x\\SKILL.md', 'C:\\p\\.agents\\skills\\x'],
])('%s is in %s', (skillMdPath, dir) => {
  expect(skillDir(skillMdPath)).toBe(dir);
});

describe('the tools a skill row shows', () => {
  const plugin = { name: 'ok', marketplace: 'acme', provider: 'claude', url: null };
  const origin = {
    source: '/Users/x/.claude/plugins/cache/team/eng/1.2.709/skills/1on1',
    skill: null,
    publisher: null,
    importedAt: '2026-12-01T00:00:00.000Z',
    autoUpdate: null,
  };

  test.each([
    ['the tool whose plugin it is', 'project', { hosts: ['agents'], plugin }, ['agents', 'claude']],
    [
      'that tool once when it holds a copy too',
      'project',
      { hosts: ['claude'], plugin },
      ['claude'],
    ],
    [
      'the tool whose plugin it was copied out of',
      'project',
      { hosts: ['agents'], origin },
      ['agents', 'claude'],
    ],
    [
      'a tool that takes only Global skills',
      'global',
      { hosts: ['agents', 'antigravity'] },
      ['agents', 'antigravity'],
    ],
  ] satisfies [string, SkillScope, Partial<SkillsListEntry>, string[]][])(
    'include %s',
    (_name, scope, fields, hosts) => {
      expect(skillClusterHosts(entry(scope, '.agents/skills/triage/SKILL.md', fields))).toEqual(
        hosts,
      );
    },
  );
});
