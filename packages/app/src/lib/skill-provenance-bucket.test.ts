import type { CatalogSkill, SkillsListEntry } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { bucketForDetected, bucketForSkill } from './skill-provenance-bucket';

const PLUGINS = '/Users/x/.claude/plugins';
const TEAM_REPO = 'https://github.com/inkeep/team-skills';

function skill(fields: Partial<SkillsListEntry>): SkillsListEntry {
  return {
    name: 'example',
    scope: 'project',
    path: '.agents/skills/example/SKILL.md',
    installed: true,
    hosts: [],
    ...fields,
  };
}

function from(source: string, fields: Partial<NonNullable<SkillsListEntry['origin']>> = {}) {
  return skill({
    origin: {
      source,
      publisher: null,
      skill: null,
      autoUpdate: null,
      importedAt: '2026-12-19T00:00:00.000Z',
      ...fields,
    },
  });
}

function detected(provenance: CatalogSkill['provenance']): CatalogSkill {
  return {
    name: 'example',
    description: '',
    files: { skillMd: '/tmp/example/SKILL.md', scripts: [], references: [] },
    sourceHarness: 'claude',
    sourceHarnesses: ['claude'],
    home: '/tmp/example',
    provenance,
    inert: { commands: false, hooks: false, mcp: false },
  };
}

test.each([
  ['with no recorded origin stands alone', skill({}), null],
  [
    'from a repository groups by it, under its owner',
    from('inkeep/open-knowledge-skills'),
    {
      kind: 'source',
      id: 'open-knowledge-skills',
      publisher: 'inkeep',
      url: 'https://www.skills.sh/inkeep/open-knowledge-skills',
    },
  ],
  [
    'whose record names a publisher shows that one, not the owner',
    from('inkeep/open-knowledge-skills', { publisher: 'openknowledge' }),
    expect.objectContaining({ publisher: 'openknowledge' }),
  ],
  [
    'from a self-hosted git address groups by it, with nobody to show',
    from('https://git.corp.internal/tools.git'),
    { kind: 'source', id: 'tools', publisher: null, url: null },
  ],
  [
    'adopted from a tool groups by that tool',
    from('adopt:cursor'),
    { kind: 'source', id: 'cursor', publisher: null, url: null },
  ],
  [
    'copied out of a plugin groups with that plugin',
    from(`${PLUGINS}/cache/ponytail/ponytail/4.8.4/skills/audit`),
    { kind: 'plugin', id: 'ponytail', publisher: null, url: null },
  ],
  [
    'copied out of a marketplace folder groups with that marketplace',
    from(`${PLUGINS}/marketplaces/eng/x`),
    { kind: 'plugin', id: 'eng', publisher: null, url: null },
  ],
  [
    'copied out of a plugin of a known marketplace sits under the marketplace, with its owner',
    from(`${PLUGINS}/cache/team/applied-ai/1.0.0/skills/codie`, { marketplaceUrl: TEAM_REPO }),
    {
      kind: 'plugin',
      id: 'applied-ai',
      publisher: null,
      url: TEAM_REPO,
      parent: { id: 'team', publisher: 'inkeep', url: TEAM_REPO, marketplace: true },
    },
  ],
  [
    'that is a plugin skill groups with the plugin',
    skill({ plugin: { name: 'ok', marketplace: 'acme', provider: 'claude', url: null } }),
    { kind: 'plugin', id: 'ok', publisher: null, url: null },
  ],
  [
    'that is a plugin skill groups with the plugin, whatever its origin',
    {
      ...from('someone/repo'),
      plugin: { name: 'ok', marketplace: 'acme', provider: 'claude', url: null },
    },
    { kind: 'plugin', id: 'ok', publisher: null, url: null },
  ],
])('a skill %s', (_what, entry, bucket) => {
  expect(bucketForSkill(entry)).toEqual(bucket);
});

test.each([
  ['with no plugin stands alone', detected({ scope: 'user' }), null],
  [
    'from a plugin with no recorded repository groups with it',
    detected({ scope: 'user', plugin: 'eng' }),
    { kind: 'plugin', id: 'eng', publisher: null, url: null },
  ],
  [
    'from a plugin groups with it and links its repository',
    detected({ scope: 'user', plugin: 'eng', repositoryUrl: TEAM_REPO }),
    { kind: 'plugin', id: 'eng', publisher: null, url: TEAM_REPO },
  ],
])('a skill found in a tool %s', (_what, entry, bucket) => {
  expect(bucketForDetected(entry)).toEqual(bucket);
});
