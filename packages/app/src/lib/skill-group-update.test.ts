import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { groupDeletableSkills, groupUpdatableSkills } from './skill-group-update';
import type { ProvenanceBucket } from './skill-provenance-bucket';

const REPO = 'inkeep/open-knowledge-skills';
const GROUP = 'PROJECT/open-knowledge-skills';

function skill(name: string, source?: string, managed = false): SkillsListEntry {
  return {
    name,
    scope: 'project',
    hosts: [],
    installed: false,
    path: name,
    managed,
    ...(source === undefined
      ? {}
      : {
          origin: { source, publisher: null, skill: null, autoUpdate: null, importedAt: 'now' },
        }),
  };
}

const skillByPrefix = new Map([
  [`${GROUP}/imported`, skill('imported', REPO)],
  [`${GROUP}/written`, skill('written')],
  [`${GROUP}/adopted`, skill('adopted', 'adopt:cursor')],
  [`${GROUP}/builtin`, skill('builtin', undefined, true)],
  [`${GROUP}-extra/other`, skill('other', 'someone/else')],
]);

const repo: ProvenanceBucket = {
  kind: 'source',
  id: 'open-knowledge-skills',
  publisher: 'inkeep',
  url: `https://www.skills.sh/${REPO}`,
};
const pack: ProvenanceBucket = { ...repo, kind: 'plugin', parent: repo };
const plugin: ProvenanceBucket = { ...repo, kind: 'plugin' };

test.each([
  ['a repository', repo],
  ['a pack of a repository', pack],
])(
  '%s group updates what has a source to fetch and deletes all but built-ins',
  (_group, bucket) => {
    const group = { groupPrefix: GROUP, bucket, skillByPrefix };
    expect(groupUpdatableSkills(group).map(({ name }) => name)).toEqual(['imported']);
    expect(groupDeletableSkills(group).map(({ name }) => name)).toEqual([
      'imported',
      'written',
      'adopted',
    ]);
  },
);

test.each([
  ["a tool's own plugin", plugin],
  ['an unknown', undefined],
])('%s group offers neither, since its files belong to someone else', (_group, bucket) => {
  const group = { groupPrefix: GROUP, bucket, skillByPrefix };
  expect(groupUpdatableSkills(group)).toEqual([]);
  expect(groupDeletableSkills(group)).toEqual([]);
});
