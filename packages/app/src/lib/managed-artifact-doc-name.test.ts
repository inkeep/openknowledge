import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { skillPreviewTabId, staleLocalSkillPreviewTwins } from '@/editor/editor-tabs';
import type { SkillPreviewFlavor } from '@/lib/doc-hash';
import { skillEntryFileLivePath, skillEntryLivePath } from '@/lib/managed-artifact-doc-name';

const skill: SkillsListEntry = {
  scope: 'project',
  name: 'triage',
  path: '.agents/skills/triage/SKILL.md',
  installed: true,
  hosts: [],
};
const linked = { ...skill, canonicalPath: 'plugins/ok/skills/triage/SKILL.md' };

test.each([
  [
    'a brain skill',
    skill,
    '.agents/skills/triage/SKILL.md',
    '.agents/skills/triage/references/notes.md',
  ],
  [
    'a brain skill reached through a link',
    linked,
    'plugins/ok/skills/triage/SKILL.md',
    'plugins/ok/skills/triage/references/notes.md',
  ],
  [
    'a skill at the top of the brain',
    { ...skill, path: 'SKILL.md' },
    'SKILL.md',
    'references/notes.md',
  ],
  [
    'a Global skill',
    { ...linked, scope: 'global' as const },
    '__skill__/global/triage',
    '__skill__/global/triage/references/notes.md',
  ],
])('%s and a file in it open at the page that holds them', (_name, entry, page, file) => {
  expect(skillEntryLivePath(entry)).toBe(page);
  expect(skillEntryFileLivePath(entry, 'references/notes.md')).toBe(file);
});

describe('opening the preview of a skill again', () => {
  const tab = (
    source: string,
    {
      flavor = 'detected',
      level = 'global',
      subtitle = 'claude',
    }: { flavor?: SkillPreviewFlavor; level?: SkillScope; subtitle?: string } = {},
  ) => skillPreviewTabId({ flavor, source, name: 'ai-sdk', subtitle, level });

  test('replaces the tab of the same skill at its earlier place, and no other', () => {
    const earlier = tab('/cache/eng/1.2.711/skills/ai-sdk');
    const opened = tab('/cache/eng/1.2.725/skills/ai-sdk');

    expect(
      staleLocalSkillPreviewTwins(
        [
          earlier,
          opened,
          tab('/cache/eng/1.2.711/skills/ai-sdk', { level: 'project' }),
          tab('/p/.agents/skills/ai-sdk', { subtitle: '.agents' }),
          tab('vercel/skills', { flavor: 'explore' }),
        ],
        { flavor: 'detected', name: 'ai-sdk', subtitle: 'claude', level: 'global' },
        opened,
      ),
    ).toEqual([earlier]);
  });

  test('replaces nothing in Explore, where one name from two repositories is two skills', () => {
    const opened = tab('acme/skills', { flavor: 'explore' });

    expect(
      staleLocalSkillPreviewTwins(
        [tab('vercel/skills', { flavor: 'explore' }), opened],
        { flavor: 'explore', name: 'ai-sdk', subtitle: 'claude', level: 'global' },
        opened,
      ),
    ).toEqual([]);
  });
});
