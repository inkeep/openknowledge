import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { serveDeviceSkillsFrom } from './device-skills-home.test-helper';
import {
  checkSkillFileText,
  deleteSkillFile,
  fetchDetectedSkillPreview,
  listDetectedSkills,
  loadSkillFileText,
  renameSkillFile,
  resolveGlobalSkillFork,
  writeSkillFile,
} from './skills-api';

vi.mock('@/lib/documents-events', () => ({ emitSkillsChanged: () => {} }));

const ANOTHER_COPY =
  "Another copy of this skill is in use now, so this one can't be changed here. Choose Resolve in the menu of the read-only copy to pick one.";

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

function homeWith(files: Readonly<Record<string, string | Uint8Array>>): string {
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

const SCRIPT = 'scripts/run.sh';
const change = {
  create: (file: { scope: 'global'; name: string; host: string }) =>
    writeSkillFile({ ...file, path: 'scripts/new.sh', content: '', createOnly: true }),
  save: (file: { scope: 'global'; name: string; host: string }) =>
    writeSkillFile({ ...file, path: SCRIPT, content: 'echo edited\n', base: 'echo same\n' }),
  rename: (file: { scope: 'global'; name: string; host: string }) =>
    renameSkillFile({ ...file, from: SCRIPT, to: 'scripts/renamed.sh' }),
  delete: (file: { scope: 'global'; name: string; host: string }) =>
    deleteSkillFile({ ...file, path: SCRIPT }),
};

test.each(['save', 'rename', 'delete'] as const)(
  'a %s that names a removed copy is refused without sending the person to Resolve when no copy differs',
  async (action) => {
    const script = `.agents/skills/shared/${SCRIPT}`;
    const folder = homeWith({
      '.agents/skills/shared/SKILL.md': skillMd('shared', 'Ours'),
      [script]: 'echo same\n',
    });
    serveDeviceSkillsFrom(folder);

    expect(await change[action]({ scope: 'global', name: 'shared', host: 'claude' })).toMatchObject(
      { ok: false, error: 'Nothing changed.' },
    );
    expect(readFileSync(join(folder, script), 'utf-8')).toBe('echo same\n');
  },
);

const LARGE_FILE = 'references/large.md';
const LARGE_TEXT = 'A line of a long reference.\n'.repeat(12_000);
const LATIN_1_FILE = 'scripts/latin-1.sh';

describe('a file of a Global skill that .agents and Cursor hold alike, and Claude and Codex hold with other text', () => {
  const home = (extra: Readonly<Record<string, string | Uint8Array>> = {}) =>
    homeWith(
      Object.fromEntries<string | Uint8Array>(
        Object.entries({
          agents: 'Ours',
          cursor: 'Ours',
          claude: 'Theirs',
          codex: 'Theirs',
        }).flatMap(([tool, description]) => [
          [`.${tool}/skills/shared/SKILL.md`, skillMd('shared', description)],
          [`.${tool}/skills/shared/${SCRIPT}`, 'echo same\n'],
          ...Object.entries(extra).map(([file, held]): [string, string | Uint8Array] => [
            `.${tool}/skills/shared/${file}`,
            held,
          ]),
        ]),
      ),
    );
  const listedScript = (folder: string) => join(folder, '.agents/skills/shared', SCRIPT);

  test.each(['agents', 'cursor', 'claude', 'codex'])(
    'is read from the copy %s holds',
    async (host) => {
      serveDeviceSkillsFrom(home());

      expect(
        await loadSkillFileText({ scope: 'global', name: 'shared', host, path: 'SKILL.md' }),
      ).toMatchObject({
        ok: true,
        text: skillMd('shared', ['agents', 'cursor'].includes(host) ? 'Ours' : 'Theirs'),
      });
      expect(
        await loadSkillFileText({ scope: 'global', name: 'shared', host, path: 'scripts/none.sh' }),
      ).toMatchObject({ ok: false, status: 404 });
    },
  );

  test.each(['agents', 'claude', 'codex'])(
    'is read whole whatever its size from the copy %s holds, and refused when it is not UTF-8',
    async (host) => {
      const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
      serveDeviceSkillsFrom(home({ [LARGE_FILE]: LARGE_TEXT, [LATIN_1_FILE]: latin1 }));
      const read = (path: string) =>
        loadSkillFileText({ scope: 'global', name: 'shared', host, path });

      expect(await read(LARGE_FILE)).toMatchObject({ ok: true, text: LARGE_TEXT });
      expect(await read(LATIN_1_FILE)).toEqual({ ok: false, status: 415 });
    },
  );

  test('is checked for changes without the text of the rest of its copy', async () => {
    const { skillRequests } = serveDeviceSkillsFrom(home());
    const file = { scope: 'global', name: 'shared', host: 'claude', path: SCRIPT } as const;
    const shown = await loadSkillFileText(file);
    const revision = shown.ok ? shown.revision : undefined;
    skillRequests.length = 0;

    expect(await checkSkillFileText(file, revision, new AbortController().signal)).toEqual({
      kind: 'unchanged',
    });
    expect(skillRequests).toEqual([
      'GET /v1/local/device/skills/shared',
      'GET /v1/local/device/detected-skills/files',
    ]);
  });

  test.each(
    (['create', 'save', 'rename', 'delete'] as const).flatMap((action) =>
      ['claude', 'codex', 'opencode'].map((host) => ({ action, host })),
    ),
  )('is left alone by a $action that names $host', async ({ action, host }) => {
    const folder = home();
    const { skillRequests } = serveDeviceSkillsFrom(folder);

    expect(await change[action]({ scope: 'global', name: 'shared', host })).toMatchObject({
      ok: false,
      error: ANOTHER_COPY,
      ...(action === 'create' ? { noticeDescription: ANOTHER_COPY } : {}),
    });
    expect(readFileSync(listedScript(folder), 'utf-8')).toBe('echo same\n');
    expect(skillRequests).toEqual(['GET /v1/local/device/skills/shared']);
  });

  test.each(
    (['save', 'rename', 'delete'] as const).flatMap((action) =>
      ['agents', 'cursor'].map((host) => ({ action, host })),
    ),
  )('is changed by a $action that names $host', async ({ action, host }) => {
    const folder = home();
    serveDeviceSkillsFrom(folder);

    expect(await change[action]({ scope: 'global', name: 'shared', host })).toMatchObject({
      ok: true,
    });
    expect(existsSync(listedScript(folder)) && readFileSync(listedScript(folder), 'utf-8')).toBe(
      action === 'save' ? 'echo edited\n' : false,
    );
  });
});
