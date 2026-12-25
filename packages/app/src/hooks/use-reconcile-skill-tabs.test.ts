import { type SkillsListEntry, skillFileLivePath, skillLivePath } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { skillFileTabId, skillPreviewTabId } from '@/editor/editor-tabs';
import {
  computeSkillTabReconcile,
  globalSkillFileHost,
  parseSkillTabPath,
  skillFileForPath,
  skillRootTabId,
  tabIdsForSkill,
  tabIdsForSkillFile,
} from './use-reconcile-skill-tabs';

describe('parseSkillTabPath', () => {
  test('parses a project skill content doc (SKILL-level, rel null)', () => {
    expect(parseSkillTabPath('.openknowledge/skills/demo/SKILL.md')).toEqual({
      scope: 'project',
      name: 'demo',
      rel: null,
    });
  });

  test('parses a global skill managed-artifact doc (SKILL-level, rel null)', () => {
    expect(parseSkillTabPath(skillLivePath('global', 'demo'))).toEqual({
      scope: 'global',
      name: 'demo',
      rel: null,
    });
  });

  test('parses a project skill reference FILE doc (carries rel)', () => {
    expect(parseSkillTabPath('.openknowledge/skills/demo/references/notes.md')).toEqual({
      scope: 'project',
      name: 'demo',
      rel: 'notes.md',
    });
  });

  test('parses a global skill reference FILE doc (carries rel)', () => {
    expect(parseSkillTabPath(skillFileLivePath('global', 'demo', 'references/notes'))).toEqual({
      scope: 'global',
      name: 'demo',
      rel: 'notes',
    });
  });

  test('rejects a non-skill doc (plain page, template content doc)', () => {
    expect(parseSkillTabPath('notes/standup.md')).toBeNull();
    expect(parseSkillTabPath('notes/.openknowledge/templates/daily.md')).toBeNull();
  });
});

describe('tabIdsForSkill', () => {
  test('selects the deleted copy and its bundle files without closing its plugin preview', () => {
    const mainTab = skillLivePath('global', 'demo');
    const fileTab = skillFileTabId({
      scope: 'global',
      name: 'demo',
      path: 'references/notes.md',
    });
    const otherSkillTab = skillLivePath('global', 'other');
    const pluginPreviewTab = skillPreviewTabId({
      flavor: 'builtin',
      source: '/Users/test/.claude/plugins/cache/acme/plugin/1.0.0/skills/demo',
      name: 'demo',
      subtitle: 'Plugin',
      level: 'global',
    });

    expect(
      tabIdsForSkill([mainTab, fileTab, otherSkillTab, pluginPreviewTab], 'global', 'demo'),
    ).toEqual([mainTab, fileTab]);
  });
});

describe('tabIdsForSkillFile', () => {
  test('selects both tab shapes for the deleted file, and only that file', () => {
    const skill = {
      scope: 'project' as const,
      name: 'demo',
      path: '.agents/skills/demo/SKILL.md',
      hosts: ['agents'],
    };
    const scriptTab = skillFileTabId({
      scope: 'project',
      name: 'demo',
      path: 'scripts/run.sh',
    });
    const refDocTab = '.agents/skills/demo/references/notes.md';
    const siblingRefTab = '.agents/skills/demo/references/other.md';
    const skillTab = '.agents/skills/demo/SKILL.md';

    expect(
      tabIdsForSkillFile([scriptTab, refDocTab, siblingRefTab, skillTab], skill, 'scripts/run.sh'),
    ).toEqual([scriptTab]);
    expect(
      tabIdsForSkillFile(
        [scriptTab, refDocTab, siblingRefTab, skillTab],
        skill,
        'references/notes.md',
      ),
    ).toEqual([refDocTab]);
  });

  test.each([
    { copies: 'one copy', conflictHosts: [], selected: ['agents', 'codex'] },
    { copies: 'copies that differ', conflictHosts: ['codex'], selected: ['agents'] },
  ])(
    'of a brain skill with $copies, selects the tabs that name $selected',
    ({ conflictHosts, selected }) => {
      const tabOf = (host: string) =>
        skillFileTabId({ scope: 'project', name: 'demo', path: 'scripts/run.sh', host });
      const skill = {
        scope: 'project' as const,
        name: 'demo',
        path: '.agents/skills/demo/SKILL.md',
        hosts: ['agents'],
        conflictHosts,
      };
      expect(tabIdsForSkillFile(['agents', 'codex'].map(tabOf), skill, 'scripts/run.sh')).toEqual(
        selected.map(tabOf),
      );
    },
  );
});

describe('globalSkillFileHost', () => {
  const skill = (hosts: string[]) => ({
    scope: 'global' as const,
    name: 'demo',
    path: `${hosts[0]}/demo/SKILL.md`,
    hosts,
  });

  test('names a tool whose name an address can carry, and no copy where only a custom folder holds the skill', () => {
    expect(globalSkillFileHost([], skill(['claude', 'codex']), 'SKILL.md')).toBe('claude');
    expect(globalSkillFileHost([], skill(['.tim/skills', 'codex']), 'SKILL.md')).toBe('codex');
    expect(globalSkillFileHost([], skill(['.tim/skills']), 'SKILL.md')).toBeUndefined();
  });
});

describe('skillFileForPath', () => {
  const demo: SkillsListEntry = {
    scope: 'project',
    name: 'demo',
    path: '.agents/skills/demo/SKILL.md',
    installed: true,
    hosts: [],
  };

  test('resolves an editable reference doc tab back to its skill and bundle path', () => {
    expect(skillFileForPath('.agents/skills/demo/references/notes.md', [demo])).toEqual({
      skill: demo,
      filePath: 'references/notes.md',
    });
  });

  test('keeps the .mdx extension of a reference named by its path', () => {
    expect(skillFileForPath('.agents/skills/demo/references/notes.mdx', [demo])).toEqual({
      skill: demo,
      filePath: 'references/notes.mdx',
    });
  });

  test('resolves a global reference to the bundle file the skill lists', () => {
    const machineSkill: SkillsListEntry = {
      ...demo,
      scope: 'global',
      path: '.claude/skills/demo/SKILL.md',
      filePaths: ['references/notes.mdx', 'scripts/run.sh'],
    };
    expect(
      skillFileForPath(skillFileLivePath('global', 'demo', 'references/notes.mdx'), [machineSkill]),
    ).toEqual({ skill: machineSkill, filePath: 'references/notes.mdx' });
    expect(
      skillFileForPath(skillFileLivePath('global', 'demo', 'references/gone.md'), [machineSkill]),
    ).toBeNull();
  });

  test('declines the SKILL doc, an unknown skill, and a plain page', () => {
    expect(skillFileForPath('.agents/skills/demo/SKILL.md', [demo])).toBeNull();
    expect(skillFileForPath('.agents/skills/other/references/notes.md', [demo])).toBeNull();
    expect(skillFileForPath('notes/standup.md', [demo])).toBeNull();
  });

  test('declines a managed built-in (read-only, no mutate menu)', () => {
    const builtin: SkillsListEntry = { ...demo, managed: true };
    expect(skillFileForPath('.agents/skills/demo/references/notes.md', [builtin])).toBeNull();
  });

  test('declines when the skill dir does not round-trip to the doc name', () => {
    const moved: SkillsListEntry = { ...demo, path: '.claude/skills/demo/SKILL.md' };
    expect(skillFileForPath('.agents/skills/demo/references/notes.md', [moved])).toBeNull();
  });
});

describe('computeSkillTabReconcile', () => {
  test('leaves a tab whose skill still exists at its scope untouched', () => {
    const actions = computeSkillTabReconcile(
      ['.openknowledge/skills/demo/SKILL.md', 'notes/standup.md'],
      [{ scope: 'project', name: 'demo', path: '.agents/skills/demo/SKILL.md' }],
    );
    expect(actions).toEqual([]);
  });

  test('tabs left on a skill moved to .agents follow it to the new folder', () => {
    const moved = {
      scope: 'project',
      name: 'demo',
      path: '.agents/skills/demo/SKILL.md',
      symlinkedHosts: ['claude'],
    } as const;
    expect(
      computeSkillTabReconcile(
        [
          '.claude/skills/demo/SKILL.md',
          '.claude/skills/demo/references/notes.md',
          'notes/standup.md',
        ],
        [moved],
      ),
    ).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: '.claude/skills/demo/SKILL.md',
        toDocumentPath: '.agents/skills/demo/SKILL.md',
      },
      {
        kind: 'retarget',
        fromDocumentPath: '.claude/skills/demo/references/notes.md',
        toDocumentPath: '.agents/skills/demo/references/notes.md',
      },
    ]);
    expect(computeSkillTabReconcile(['.claude/skills/demo/SKILL.md'], [moved], () => true)).toEqual(
      [],
    );
  });

  test('a tab on a different same-named skill in another folder stays where it is', () => {
    expect(
      computeSkillTabReconcile(
        ['.claude/skills/demo/SKILL.md'],
        [
          {
            scope: 'project',
            name: 'demo',
            path: '.agents/skills/demo/SKILL.md',
            conflictHosts: ['claude'],
          } as Pick<SkillsListEntry, 'scope' | 'name' | 'path'>,
        ],
      ),
    ).toEqual([]);
  });

  test('retargets an orphaned project SKILL tab to the OTHER scope when the skill moved there', () => {
    const actions = computeSkillTabReconcile(
      ['.openknowledge/skills/demo/SKILL.md'],
      [{ scope: 'global', name: 'demo', path: '~/.claude/skills/demo/SKILL.md' }],
    );
    expect(actions).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: '.openknowledge/skills/demo/SKILL.md',
        toDocumentPath: skillLivePath('global', 'demo'),
      },
    ]);
  });

  test('a brain tab whose skill moved to Global follows it to the tab that names its copy', () => {
    const brainTab = '.claude/skills/demo/SKILL.md';
    const moved = {
      scope: 'global' as const,
      name: 'demo',
      path: '.agents/skills/demo/SKILL.md',
      hosts: ['agents'],
    };
    const followed = skillLivePath('global', 'demo', 'agents');
    expect(computeSkillTabReconcile([brainTab], [moved])).toEqual([
      { kind: 'retarget', fromDocumentPath: brainTab, toDocumentPath: followed },
    ]);
    const companion = '.claude/skills/demo/references/notes.md';
    expect(computeSkillTabReconcile([companion, skillRootTabId(followed)], [moved])).toEqual([
      { kind: 'close', documentPath: companion },
    ]);

    const unnamed = skillLivePath('global', 'demo');
    const openUnnamed = skillRootTabId(unnamed);
    expect(computeSkillTabReconcile([brainTab, openUnnamed], [moved])).toEqual([
      { kind: 'retarget', fromDocumentPath: brainTab, toDocumentPath: unnamed },
    ]);
    expect(computeSkillTabReconcile([companion, openUnnamed], [moved])).toEqual([
      { kind: 'close', documentPath: companion },
    ]);
  });

  test('retargets an orphaned global SKILL tab to the brain entry REAL doc', () => {
    const actions = computeSkillTabReconcile(
      [skillLivePath('global', 'demo')],
      [{ scope: 'project', name: 'demo', path: '.agents/skills/demo/SKILL.md' }],
    );
    expect(actions).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: skillLivePath('global', 'demo'),
        toDocumentPath: '.agents/skills/demo/SKILL.md',
      },
    ]);
  });

  test('closes an orphaned SKILL tab when the skill is gone from both scopes', () => {
    const actions = computeSkillTabReconcile(
      ['.openknowledge/skills/gone/SKILL.md'],
      [{ scope: 'project', name: 'other', path: '.agents/skills/other/SKILL.md' }],
    );
    expect(actions).toEqual([
      { kind: 'close', documentPath: '.openknowledge/skills/gone/SKILL.md' },
    ]);
  });

  test('keeps a skill folder page open as a plain page when it is still in the brain after the skill stops being one', () => {
    const listed = new Set([
      '.claude/skills/demo/NOTES.md',
      '.claude/skills/demo/references/guide.md',
    ]);
    const actions = computeSkillTabReconcile(
      [
        '.claude/skills/demo/NOTES.md',
        '.claude/skills/demo/references/guide.md',
        '.claude/skills/gone/SKILL.md',
      ],
      [],
      () => false,
      () => false,
      (documentPath) => listed.has(documentPath),
    );
    expect(actions).toEqual([{ kind: 'close', documentPath: '.claude/skills/gone/SKILL.md' }]);
  });

  test('closes a reference FILE tab when its skill moved scope and the SKILL tab carries it', () => {
    const actions = computeSkillTabReconcile(
      ['.openknowledge/skills/demo/SKILL.md', '.openknowledge/skills/demo/references/notes.md'],
      [{ scope: 'global', name: 'demo', path: '~/.claude/skills/demo/SKILL.md' }],
    );
    expect(actions).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: '.openknowledge/skills/demo/SKILL.md',
        toDocumentPath: skillLivePath('global', 'demo'),
      },
      { kind: 'close', documentPath: '.openknowledge/skills/demo/references/notes.md' },
    ]);
  });

  test('promotes only ONE of several lone bundle FILE tabs, closing the rest', () => {
    const actions = computeSkillTabReconcile(
      ['.claude/skills/demo/mocking.md', '.claude/skills/demo/tests.md'],
      [{ scope: 'global', name: 'demo', path: '~/.claude/skills/demo/SKILL.md' }],
    );
    expect(actions).toEqual([
      {
        kind: 'retarget',
        fromDocumentPath: '.claude/skills/demo/mocking.md',
        toDocumentPath: skillLivePath('global', 'demo'),
      },
      { kind: 'close', documentPath: '.claude/skills/demo/tests.md' },
    ]);
  });

  test('closes a companion bundle tab when its skill is deleted', () => {
    expect(computeSkillTabReconcile(['.claude/skills/demo/mocking.md'], [])).toEqual([
      { kind: 'close', documentPath: '.claude/skills/demo/mocking.md' },
    ]);
    expect(computeSkillTabReconcile(['__skill__/global/demo/mocking'], [])).toEqual([
      { kind: 'close', documentPath: '__skill__/global/demo/mocking' },
    ]);
  });

  test('leaves a companion bundle tab alone while its skill still exists', () => {
    expect(
      computeSkillTabReconcile(
        ['.claude/skills/demo/mocking.md'],
        [{ scope: 'project', name: 'demo', path: '.claude/skills/demo/SKILL.md' }],
      ),
    ).toEqual([]);
  });
});

describe('scope-move window', () => {
  const brainTab = '.claude/skills/grill-me/SKILL.md';

  test('does NOT close a skill tab while its move is still in flight', () => {
    const actions = computeSkillTabReconcile([brainTab], [], () => true);
    expect(actions).toEqual([]);
  });

  test('leaves a tab the server renamed to the rename redirect instead of closing it', () => {
    const renamed = `${brainTab.slice(0, -'/SKILL.md'.length)}/references/notes.md`;
    const actions = computeSkillTabReconcile(
      [brainTab, renamed],
      [],
      () => false,
      (documentPath) => documentPath === renamed,
    );
    expect(actions).toEqual([{ kind: 'close', documentPath: brainTab }]);
  });

  test('retargets once the skill lands at its new scope', () => {
    const actions = computeSkillTabReconcile(
      [brainTab],
      [{ scope: 'global', name: 'grill-me', path: '.agents/skills/grill-me/SKILL.md' }],
      () => true,
    );
    expect(actions).toEqual([
      { kind: 'retarget', fromDocumentPath: brainTab, toDocumentPath: '__skill__/global/grill-me' },
    ]);
  });
});

test('closes a residual source companion when the destination skill root is already open', () => {
  const companion = '.agents/skills/demo/references/guide.md';
  const destination = skillFileTabId({ scope: 'global', name: 'demo', path: 'SKILL.md' });
  expect(
    computeSkillTabReconcile(
      [destination, companion],
      [{ scope: 'global', name: 'demo', path: '.agents/skills/demo/SKILL.md' }],
    ),
  ).toEqual([{ kind: 'close', documentPath: companion }]);
});
