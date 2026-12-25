import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import {
  fetchDetectedSkillPreview,
  listDetectedSkills,
  resolveGlobalSkillFork,
} from './skills-api';

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

function homeWith(files: Readonly<Record<string, string>>): string {
  const home = mkdtempSync(join(tmpdir(), 'ok-detected-preview-test-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), text);
  }
  return home;
}

const PLUGIN = '.claude/plugins/cache/team/eng/1.0.0';

function homeWithPluginSkill(): string {
  const home = homeWith({
    [`${PLUGIN}/skills/review/SKILL.md`]: skillMd('review', 'Reviews code'),
    [`${PLUGIN}/skills/review/references/guide.md`]: 'Guide\n',
    [`${PLUGIN}/.claude-plugin/plugin.json`]: JSON.stringify({ name: 'eng', version: '1.0.0' }),
  });
  writeFileSync(
    join(home, '.claude/plugins/installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'eng@team': [{ scope: 'user', installPath: join(home, PLUGIN), version: '1.0.0' }],
      },
    }),
  );
  return home;
}

test("the skills other tools hold list the brain's ahead of this computer's, each with its plugin", async () => {
  const home = homeWithPluginSkill();
  const endpoint = serveDeviceSkillsFrom(home);
  const requested: string[] = [];
  vi.stubGlobal('window', { location: new URL('http://localhost:5173/') });
  vi.stubGlobal('fetch', async (input: string | URL) => {
    requested.push(new URL(input).pathname);
    return Response.json({
      items: [
        {
          name: 'frontend-design',
          description: null,
          path: '/plugins/acme/skills/frontend-design',
          hosts: ['claude', 'codex'],
          filePaths: ['SKILL.md', 'colors.md'],
          plugin: { name: 'acme', marketplace: 'market', provider: 'claude', url: null },
          outsideBrain: true,
        },
        {
          name: 'handy',
          description: 'Helps',
          path: '.cursor/skills/handy',
          hosts: ['cursor'],
          filePaths: ['SKILL.md'],
          plugin: null,
          outsideBrain: false,
        },
      ],
      nextCursor: null,
    });
  });
  onTestFinished(() => void vi.unstubAllGlobals());

  const review = join(home, PLUGIN, 'skills/review');
  const inert = { commands: false, hooks: false, mcp: false };
  expect(await listDetectedSkills()).toEqual({
    ok: true,
    packs: [],
    skills: [
      {
        name: 'frontend-design',
        description: '',
        files: {
          skillMd: '/plugins/acme/skills/frontend-design/SKILL.md',
          scripts: [],
          references: ['/plugins/acme/skills/frontend-design/colors.md'],
        },
        sourceHarness: 'claude',
        sourceHarnesses: ['claude', 'codex'],
        home: '/plugins/acme/skills/frontend-design',
        provenance: {
          scope: 'project',
          plugin: 'acme',
          marketplace: 'market',
          pluginProvider: 'claude',
        },
        inert,
        outsideProject: true,
      },
      {
        name: 'handy',
        description: 'Helps',
        files: { skillMd: '.cursor/skills/handy/SKILL.md', scripts: [], references: [] },
        sourceHarness: 'cursor',
        sourceHarnesses: ['cursor'],
        home: '.cursor/skills/handy',
        provenance: { scope: 'project' },
        inert,
      },
      {
        name: 'review',
        description: 'Reviews code',
        files: {
          skillMd: join(review, 'SKILL.md'),
          scripts: [],
          references: [join(review, 'references/guide.md')],
        },
        sourceHarness: 'claude',
        sourceHarnesses: ['claude'],
        home: review,
        provenance: {
          scope: 'user',
          plugin: 'eng',
          marketplace: 'team',
          pluginProvider: 'claude',
        },
        inert,
      },
    ],
  });
  expect(requested).toEqual(['/v1/local/detected-skills']);
  expect(endpoint.skillRequests).toEqual(['GET /v1/local/device/detected-skills']);
});

test('the preview of a detected Global skill is read file by file from the detected read', async () => {
  const home = homeWithPluginSkill();
  const endpoint = serveDeviceSkillsFrom(home);

  expect(
    await fetchDetectedSkillPreview({
      scope: 'global',
      source: join(home, PLUGIN, 'skills/review'),
    }),
  ).toEqual({
    ok: true,
    name: 'review',
    description: 'Reviews code',
    skillMd: skillMd('review', 'Reviews code'),
    files: [{ relPath: 'references/guide.md', content: 'Guide\n' }],
    plugin: {
      provider: 'claude',
      plugin: 'eng',
      version: null,
      marketplace: 'team',
      repositoryUrl: null,
    },
  });
  expect(endpoint.skillRequests).toEqual([
    'GET /v1/local/device/detected-skills',
    'GET /v1/local/device/detected-skills/files',
    'GET /v1/local/device/detected-skills/files',
  ]);

  expect(
    await fetchDetectedSkillPreview({ scope: 'global', source: join(home, '.claude') }),
  ).toEqual({ ok: false, error: 'This skill is no longer detected.' });
});

test('the other copy of a forked Global skill is previewed with its own text and settled by resolve', async () => {
  const home = homeWith({
    '.agents/skills/shared/SKILL.md': skillMd('shared', 'The agents copy'),
    '.codex/skills/shared/SKILL.md': skillMd('shared', 'The Codex copy'),
  });
  serveDeviceSkillsFrom(home);

  expect(
    await fetchDetectedSkillPreview({ scope: 'global', source: '.codex/skills/shared/SKILL.md' }),
  ).toEqual({
    ok: true,
    name: 'shared',
    description: 'The Codex copy',
    skillMd: skillMd('shared', 'The Codex copy'),
    files: [],
  });

  expect(await resolveGlobalSkillFork({ name: 'shared', keep: 'not-a-tool' })).toMatchObject({
    ok: false,
  });
  expect(readFileSync(join(home, '.agents/skills/shared/SKILL.md'), 'utf-8')).toBe(
    skillMd('shared', 'The agents copy'),
  );

  expect(await resolveGlobalSkillFork({ name: 'shared', keep: 'codex' })).toEqual({
    ok: true,
    warnings: [],
  });
  expect(readFileSync(join(home, '.agents/skills/shared/SKILL.md'), 'utf-8')).toBe(
    skillMd('shared', 'The Codex copy'),
  );
  expect(
    await fetchDetectedSkillPreview({ scope: 'global', source: '.codex/skills/shared/SKILL.md' }),
  ).toEqual({ ok: false, error: 'This skill is no longer detected.' });
});
