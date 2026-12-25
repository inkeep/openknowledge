import type { CatalogSkill, SkillsListEntry } from '@inkeep/openknowledge-core';
import { describe, expect, it } from 'vitest';
import {
  buildSkillsTreePaths,
  detectedId,
  EMPTY_SCOPE_SENTINEL,
  isSkillDocActive,
  type SkillsTreePathsInput,
} from './skills-tree-paths';

const OKS = 'inkeep/open-knowledge-skills';

function skill(name: string, over: Partial<SkillsListEntry> = {}): SkillsListEntry {
  return {
    name,
    scope: 'project',
    path: `.agents/skills/${name}/SKILL.md`,
    installed: false,
    hosts: [],
    ...over,
  };
}

function imported(name: string, source: string, over: Partial<SkillsListEntry> = {}) {
  const origin = { source, publisher: null, skill: null, autoUpdate: null, importedAt: 'now' };
  return skill(name, { origin, ...over });
}

function found(name: string, provenance: CatalogSkill['provenance']): CatalogSkill {
  return {
    name,
    description: '',
    files: { skillMd: `/x/${name}/SKILL.md`, scripts: [], references: [] },
    sourceHarness: 'claude',
    sourceHarnesses: ['claude'],
    home: `/x/${name}`,
    provenance,
    inert: { commands: false, hooks: false, mcp: false },
  };
}

const foundGlobal = (name: string) => found(name, { scope: 'user' });
const inPlugin = (name: string, plugin: string, scope: 'project' | 'user' = 'project') =>
  found(name, { scope, plugin });

function build(over: Partial<SkillsTreePathsInput> = {}) {
  return buildSkillsTreePaths({
    skills: [],
    detected: null,
    scopeLabel: { project: 'PROJECT', global: 'GLOBAL' },
    filesByKey: {},
    detectedFilesById: {},
    userExpanded: new Set(),
    hostQualifierOf: () => undefined,
    rowKeyFor: (s) => `${s.scope}:${s.name}`,
    isSkillMdActive: () => false,
    isFileActive: () => false,
    isDetectedActive: () => false,
    ...over,
  });
}

it.each([
  ['nothing at all', {}, ['PROJECT', 'GLOBAL']],
  ['a brain skill', { skills: [skill('a')] }, ['GLOBAL']],
  ['a skill found in a tool', { detected: [foundGlobal('found')] }, ['PROJECT']],
] satisfies [string, Partial<SkillsTreePathsInput>, string[]][])(
  'both places show, open, with a placeholder in an empty one: %s',
  (_what, input, empty) => {
    const tree = build(input);
    expect(tree.paths).toEqual(expect.arrayContaining(['PROJECT/', 'GLOBAL/']));
    expect(tree.expanded).toEqual(['PROJECT/', 'GLOBAL/']);
    expect(tree.paths.filter((path) => path.endsWith(EMPTY_SCOPE_SENTINEL))).toEqual(
      empty.map((scope) => `${scope}/${EMPTY_SCOPE_SENTINEL}`),
    );
  },
);

describe('the name on a skill row', () => {
  it.each([
    ['drops the pack prefix', [skill('open-knowledge-pack-trip-log')], ['PROJECT/trip-log']],
    [
      'keeps it when two rows would read the same',
      [skill('trip-log'), skill('open-knowledge-pack-trip-log')],
      ['PROJECT/trip-log', 'PROJECT/open-knowledge-pack-trip-log'],
    ],
    [
      'adds the tool when even the full names are the same',
      [skill('trip-log', { hosts: ['claude'] }), skill('trip-log', { hosts: ['agents'] })],
      ['PROJECT/trip-log (claude)', 'PROJECT/trip-log (.agents)'],
    ],
    [
      'stays short when the other one is in the other place',
      [
        skill('open-knowledge-pack-trip-log'),
        skill('open-knowledge-pack-trip-log', { scope: 'global' }),
      ],
      ['PROJECT/trip-log', 'GLOBAL/trip-log'],
    ],
  ])('%s', (_what, skills, rows) => {
    const tree = build({ skills, hostQualifierOf: (s) => s.hosts[0] });
    expect([...tree.skillByPrefix.keys()]).toEqual(rows);
  });
});

describe('skills found in a tool', () => {
  it.each([
    [
      'sit in the place they were found in',
      { detected: [found('found', { scope: 'project' })] },
      ['PROJECT/found'],
    ],
    [
      'are left out when a skill of that name is listed already, wherever either sits',
      {
        skills: [skill('here'), skill('there', { scope: 'global' })],
        detected: [foundGlobal('here'), found('there', { scope: 'project' })],
      },
      [],
    ],
    [
      "are left out when they are OpenKnowledge's own, under its names of now and before",
      {
        detected: [
          'openknowledge',
          'openknowledge-write-skill',
          'open-knowledge',
          'open-knowledge-discovery',
        ].map(foundGlobal),
      },
      [],
    ],
    [
      'keep the pack prefix when the short name is taken',
      {
        skills: [skill('notes', { scope: 'global' })],
        detected: [foundGlobal('open-knowledge-pack-notes')],
      },
      ['GLOBAL/open-knowledge-pack-notes'],
    ],
    [
      'do not take the row of the one that came first',
      { detected: [foundGlobal('notes'), foundGlobal('notes')] },
      ['GLOBAL/notes'],
    ],
  ] satisfies [string, Partial<SkillsTreePathsInput>, string[]][])('%s', (_what, input, rows) => {
    const tree = build(input);
    expect([...tree.detectedByPrefix.keys()]).toEqual(rows);
    expect(tree.paths).toEqual([...new Set(tree.paths)]);
  });

  it('show their files once loaded, and stay open', () => {
    const s = foundGlobal('found');
    const tree = build({
      detected: [s],
      detectedFilesById: { [detectedId(s)]: ['references/x.md'] },
    });
    expect(tree.paths).toContain('GLOBAL/found/references/x.md');
    expect(tree.expanded).toContain('GLOBAL/found/');
  });
});

describe('the row of what is open', () => {
  const files = { filesByKey: { 'project:trip-log': [{ path: 'references/x.md' }] } };
  const listed = { skills: [skill('trip-log')], detected: [foundGlobal('found')], ...files };

  it('is one of the rows of each skill: its SKILL.md and its files', () => {
    expect(build(listed).paths).toEqual([
      'PROJECT/',
      'GLOBAL/',
      'PROJECT/trip-log/SKILL.md',
      'PROJECT/trip-log/references/x.md',
      'GLOBAL/found/SKILL.md',
    ]);
  });

  it.each([
    [
      'SKILL.md before a file or a found skill',
      { isSkillMdActive: () => true, isFileActive: () => true, isDetectedActive: () => true },
      'PROJECT/trip-log/SKILL.md',
      'PROJECT/trip-log/',
    ],
    [
      'a file of the skill',
      { isFileActive: (_skill, path) => path === 'references/x.md' },
      'PROJECT/trip-log/references/x.md',
      'PROJECT/trip-log/',
    ],
    ['a found skill', { isDetectedActive: () => true }, 'GLOBAL/found/SKILL.md', 'GLOBAL/found/'],
  ] satisfies [string, Partial<SkillsTreePathsInput>, string, string][])(
    'is %s, with its folder open',
    (_what, open, activePath, folder) => {
      const tree = build({ ...listed, ...open });
      expect(tree.activePath).toBe(activePath);
      expect(tree.expanded).toContain(folder);
    },
  );

  it('opens the group it sits in', () => {
    const tree = build({
      skills: [imported('a', OKS), imported('b', OKS)],
      isSkillMdActive: (s) => s.name === 'a',
    });
    expect(tree.activePath).toBe('PROJECT/open-knowledge-skills/a/SKILL.md');
    expect(tree.expanded).toContain('PROJECT/open-knowledge-skills/');
  });

  const documentPath = '.claude/skills/demo/SKILL.md';
  const other = '.claude/skills/other/SKILL.md';
  it.each([
    ['its page is the one shown', { activePath: documentPath }, true],
    ['another page is shown', { activePath: other }, false],
    ['something that is not a page is shown', { activeTargetKind: 'skill-preview' }, false],
    ['its tab is closed', { openTabs: [other] }, false],
  ])('counts a skill as open when %s', (_when, over, active) => {
    const shown = {
      activeTargetKind: 'doc',
      activePath: documentPath,
      openTabs: [documentPath, other],
      documentPath,
    };
    expect(isSkillDocActive({ ...shown, ...over })).toBe(active);
  });
});

it('folders the user opened stay open while they still name something', () => {
  const group = 'PROJECT/open-knowledge-skills/';
  const tree = build({
    skills: [skill('mine'), imported('a', OKS), imported('b', OKS)],
    userExpanded: new Set(['PROJECT/mine/', group, 'PROJECT/gone/']),
  });
  expect(tree.expanded).toEqual(['PROJECT/', 'GLOBAL/', 'PROJECT/mine/', group]);
});

describe('groups by where skills came from', () => {
  const groupsOf = (tree: ReturnType<typeof build>) => [...tree.groupByPrefix.keys()];
  const packed = (name: string, pack: string) => imported(name, OKS, { pack });

  it('takes two from one repository in one place, built-ins included', () => {
    const tree = build({
      skills: [
        imported('open-knowledge-discovery', OKS),
        imported('b', OKS),
        imported('c', OKS, { scope: 'global' }),
      ],
    });
    expect(groupsOf(tree)).toEqual(['PROJECT/open-knowledge-skills']);
    expect([...tree.skillByPrefix.keys()]).toEqual([
      'PROJECT/open-knowledge-skills/open-knowledge-discovery',
      'PROJECT/open-knowledge-skills/b',
      'GLOBAL/c',
    ]);
  });

  it('names a repository called just skills by its owner, whether or not another owner has one', () => {
    const two = (source: string, index: number) => [
      imported(`a${index}`, source),
      imported(`b${index}`, source),
    ];
    const groups = (...sources: string[]) =>
      [...build({ skills: sources.flatMap(two) }).groupByPrefix].map(([prefix, { publisher }]) => [
        prefix,
        publisher,
      ]);

    expect(groups('anthropics/skills')).toEqual([['PROJECT/anthropics', 'anthropics']]);
    expect(groups('anthropics/skills', 'mattpocock/skills')).toEqual([
      ['PROJECT/anthropics', 'anthropics'],
      ['PROJECT/mattpocock', 'mattpocock'],
    ]);
    expect(groups('anthropics/skills', 'https://git.corp.example/skills.git')).toEqual([
      ['PROJECT/anthropics', 'anthropics'],
      ['PROJECT/skills', null],
    ]);
  });

  it('never counts repositories of two owners as one, whatever they share as a name', () => {
    const tree = build({ skills: [imported('a', 'acme/tools'), imported('b', 'corp/tools')] });
    expect(groupsOf(tree)).toEqual([]);
  });

  it('nests packs under their repository when it brought more than one thing', () => {
    const packs = build({ skills: [packed('a', 'alpha'), packed('c', 'beta')] });
    expect([...packs.groupByPrefix].map(([prefix, { kind }]) => [prefix, kind])).toEqual([
      ['PROJECT/open-knowledge-skills', 'source'],
      ['PROJECT/open-knowledge-skills/alpha', 'plugin'],
      ['PROJECT/open-knowledge-skills/beta', 'plugin'],
    ]);
    expect(packs.skillByPrefix.get('PROJECT/open-knowledge-skills/alpha/a')?.name).toBe('a');

    const besideLoose = build({ skills: [packed('a', 'alpha'), imported('loose', OKS)] });
    expect([...besideLoose.skillByPrefix.keys()]).toEqual([
      'PROJECT/open-knowledge-skills/alpha/a',
      'PROJECT/open-knowledge-skills/loose',
    ]);

    const alone = build({ skills: [packed('a', 'alpha'), packed('b', 'alpha')] });
    expect(groupsOf(alone)).toEqual(['PROJECT/alpha']);
  });

  it('keeps one marketplace together when only some of its skills know its owner', () => {
    const team = { scope: 'project', marketplace: 'team' };
    const tree = build({
      skills: [imported('codie', '/Users/x/.claude/plugins/cache/team/ai/1.0/skills/codie')],
      detected: [
        found('pr', {
          ...team,
          plugin: 'eng',
          repositoryUrl: 'https://github.com/inkeep/team-skills',
        }),
        found('ship', { ...team, plugin: 'gtm' }),
      ],
    });
    expect(groupsOf(tree)).toEqual([
      'PROJECT/team',
      'PROJECT/team/ai',
      'PROJECT/team/eng',
      'PROJECT/team/gtm',
    ]);
    expect(tree.groupByPrefix.get('PROJECT/team')).toMatchObject({
      kind: 'source',
      publisher: 'inkeep',
    });
    expect(tree.skillByPrefix.has('PROJECT/team/ai/codie')).toBe(true);
    expect(tree.detectedByPrefix.get('PROJECT/team/eng/pr')?.name).toBe('pr');
  });

  it('shows a plugin skill beside the copy made of it', () => {
    const tree = build({
      skills: [imported('pr', '/home/u/.claude/plugins/cache/mkt/eng/4.0.0/skills/pr')],
      detected: [inPlugin('pr', 'eng'), inPlugin('review', 'eng')],
    });
    expect(groupsOf(tree)).toEqual(['PROJECT/eng']);
    expect([...tree.skillByPrefix.keys()]).toEqual(['PROJECT/eng/pr']);
    expect([...tree.detectedByPrefix.keys()]).toEqual([
      'PROJECT/eng/pr (eng)',
      'PROJECT/eng/review',
    ]);
  });

  it('gives a lone plugin skill the group of its plugin, apart from your own of that name', () => {
    const tree = build({ skills: [skill('pr')], detected: [inPlugin('pr', 'eng')] });
    expect([...tree.skillByPrefix.keys()]).toEqual(['PROJECT/pr']);
    expect([...tree.detectedByPrefix.keys()]).toEqual(['PROJECT/eng/pr']);
    expect(tree.groupByPrefix.get('PROJECT/eng')?.kind).toBe('plugin');
  });

  it('forms no group under the name of a skill beside it, unless the skill is its own', () => {
    const repo = build({
      skills: [imported('a', OKS), imported('b', OKS), skill('open-knowledge-skills')],
    });
    expect(groupsOf(repo)).toEqual([]);
    expect([...repo.skillByPrefix.keys()]).toEqual([
      'PROJECT/a',
      'PROJECT/b',
      'PROJECT/open-knowledge-skills',
    ]);

    const audit = inPlugin('ponytail-audit', 'ponytail', 'user');
    const taken = build({ skills: [skill('ponytail', { scope: 'global' })], detected: [audit] });
    expect(groupsOf(taken)).toEqual([]);
    expect([...taken.detectedByPrefix.keys()]).toEqual(['GLOBAL/ponytail-audit']);

    const own = build({ detected: [inPlugin('ponytail', 'ponytail', 'user'), audit] });
    expect(groupsOf(own)).toEqual(['GLOBAL/ponytail']);
    expect([...own.detectedByPrefix.keys()]).toEqual([
      'GLOBAL/ponytail/ponytail',
      'GLOBAL/ponytail/ponytail-audit',
    ]);
  });
});
