import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_DEVICE_SKILLS_PATH } from '@inkeep/openknowledge-core/local-api';
import type { BrainSkill, BrainSkillsListSuccess } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import { createDeviceSkillsApi } from './device-skills-api.ts';
import { readonlySkill, skillCopyFixture } from './skill-copy-fixture.test-helper.ts';

vi.mock(import('node:fs'), async (importOriginal) => {
  const fs = { ...(await importOriginal()) };
  vi.spyOn(fs, 'readFileSync');
  return fs;
});

function deviceSkills(home: string) {
  const { handle } = createDeviceSkillsApi({ home });
  return async (suffix: string) => {
    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}${suffix}`),
    );
    assert.ok(response);
    return response;
  };
}

function skillReads(home: string) {
  return vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => String(path))
    .filter((path) => path.startsWith(home) && /(?:SKILL\.md|guide\.md|run\.sh)$/.test(path))
    .sort();
}

function installWriterPlugin(home: string) {
  const installPath = join(home, '.claude/plugins/cache/team/eng/1.0.0');
  mkdirSync(join(installPath, '.claude-plugin'), { recursive: true });
  writeFileSync(
    join(installPath, '.claude-plugin/plugin.json'),
    JSON.stringify({ name: 'eng', version: '1.0.0' }),
  );
  writeFileSync(
    join(home, '.claude/plugins/installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: { 'eng@team': [{ scope: 'user', installPath, version: '1.0.0' }] },
    }),
  );
  return readonlySkill(installPath, 'skills', 'writer', 'Upstream.');
}

test('a one-name content page reads only the preferred copy after indexing', async () => {
  const home = skillCopyFixture();
  const first = readonlySkill(home, '.agents/skills', 'alpha');
  readonlySkill(home, '.claude/skills', 'alpha', 'A fork.');
  readonlySkill(home, '.agents/skills', 'beta');
  const get = deviceSkills(home);
  const warm = await get('?includeTotalCount=true');
  expect(await warm.json()).toMatchObject({ totalCount: 2 });
  vi.mocked(readFileSync).mockClear();

  const page = await get('?includeContent=true&limit=1');
  expect(await page.json()).toMatchObject({
    items: [{ name: 'alpha', forks: [{ host: 'claude' }] }],
  });
  expect(skillReads(home)).toEqual([
    join(first, 'SKILL.md'),
    join(first, 'references/guide.md'),
    join(first, 'run.sh'),
  ]);
});

test('walking content pages keeps the complete records, including forks and provenance', async () => {
  const home = skillCopyFixture();
  for (const name of ['zeta', 'beta', 'alpha', 'delta'])
    readonlySkill(home, '.agents/skills', name);
  const agents = readonlySkill(home, '.agents/skills', 'writer', 'Agents copy.');
  const claude = readonlySkill(home, '.claude/skills', 'writer', 'Claude copy.');
  const upstream = installWriterPlugin(home);
  const get = deviceSkills(home);
  const query = '?includeContent=true&includeTotalCount=true';
  const full: BrainSkillsListSuccess = await (await get(query)).json();
  expect(full.nextCursor).toBeNull();
  expect(full.totalCount).toBe(5);

  const walked: BrainSkill[] = [];
  let cursor = '';
  for (const names of [['alpha', 'beta'], ['delta', 'writer'], ['zeta']]) {
    const response = await get(`${query}&limit=2${cursor}`);
    expect(response.status).toBe(200);
    const page: BrainSkillsListSuccess = await response.json();
    expect(page.items.map((item) => item.name)).toEqual(names);
    expect(page).toMatchObject({ totalCount: 5, etag: null, hostAliases: {} });
    walked.push(...page.items);
    cursor = page.nextCursor === null ? '' : `&cursor=${encodeURIComponent(page.nextCursor)}`;
  }
  expect(cursor).toBe('');
  expect(JSON.stringify(walked)).toBe(JSON.stringify(full.items));
  const writer = walked.find((item) => item.name === 'writer');
  expect(writer).toMatchObject({
    path: '.agents/skills/writer/SKILL.md',
    hosts: ['agents'],
    forks: [{ host: 'claude', path: '.claude/skills/writer/SKILL.md' }],
    origin: { source: upstream, skill: 'writer' },
    modified: false,
    files: expect.arrayContaining([
      { path: 'SKILL.md', text: readFileSync(join(agents, 'SKILL.md'), 'utf8') },
    ]),
  });
  expect(await (await get('/writer?host=agents&includeContent=true')).json()).toEqual(writer);
  expect(await (await get('/writer?host=claude&includeContent=true')).json()).toMatchObject({
    hosts: ['claude'],
    forks: [{ host: 'agents' }],
    files: expect.arrayContaining([
      { path: 'SKILL.md', text: readFileSync(join(claude, 'SKILL.md'), 'utf8') },
    ]),
  });
  expect((await get('?host=claude')).status).toBe(400);
});

test('explicit metadata pages match the default without reopening indexed skill files', async () => {
  const home = skillCopyFixture();
  const first = readonlySkill(home, '.agents/skills', 'alpha');
  readonlySkill(home, '.agents/skills', 'beta');
  const get = deviceSkills(home);
  const query = '?limit=1&includeTotalCount=true';
  const content = await get(`${query}&includeContent=true`);
  expect(await content.json()).toMatchObject({ items: [{ name: 'alpha' }], totalCount: 2 });
  expect(skillReads(home)).toContain(join(first, 'references/guide.md'));
  vi.mocked(readFileSync).mockClear();

  const expected = await (await get(query)).text();
  const response = await get(`${query}&includeContent=false`);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toBe(expected);
  const page: BrainSkillsListSuccess = JSON.parse(text);
  expect(page.items).toMatchObject([
    { name: 'alpha', filePaths: ['references/guide.md', 'run.sh'] },
  ]);
  expect(page.items[0]).not.toHaveProperty('files');
  expect(skillReads(home)).toEqual([]);
});

test.each([
  { query: '?limit=1&includeContent=true', status: 200 },
  { query: '?limit=1&includeContent=true&cursor=invalid', status: 400 },
])(
  'a list with $query records the original plugin copy outside the page',
  async ({ query, status }) => {
    const home = skillCopyFixture();
    readonlySkill(home, '.agents/skills', 'alpha');
    const upstream = installWriterPlugin(home);
    const dir = join(home, '.agents/skills/writer');
    mkdirSync(dir, { recursive: true });
    const manifest = join(dir, 'SKILL.md');
    const original = '---\nname: writer\ndescription: Local writer\n---\nOriginal.\n';
    writeFileSync(manifest, original);
    const get = deviceSkills(home);
    const page = await get(query);
    expect(page.status).toBe(status);
    expect(await page.json()).toMatchObject(
      status === 200 ? { items: [{ name: 'alpha' }] } : { code: 'BAD_REQUEST' },
    );

    writeFileSync(manifest, `${original}Local edit.\n`);
    const writer = await get('/writer');
    expect(await writer.json()).toMatchObject({ origin: { source: upstream }, modified: true });
  },
);
