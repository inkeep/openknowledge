import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_DEVICE_SKILLS_PATH } from '@inkeep/openknowledge-core/local-api';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { createDeviceSkillsApi } from './device-skills-api.ts';
import * as disk from './fs-traced.ts';
import { scanGlobalInPlaceSkills, scanInPlaceSkills } from './in-place-skills.ts';
import * as machineCatalog from './machine-skill-catalog.ts';
import { createMachineSkillOperations } from './machine-skill-operations.ts';
import { skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { migrateStoreSkillsInPlace } from './skill-migrate.ts';
import { recordSkillPlacement, resyncRecordedSkillCopies } from './skill-placements.ts';
import { projectInPlaceSkill, removeInPlaceSkillCopies } from './skill-projection.ts';

const AGENTS = '.agents/skills/writer';
const CLAUDE = '.claude/skills/writer';
const CODEX = '.codex/skills/writer';
const skillMd = (body: string, name = 'writer') =>
  `---\nname: ${name}\ndescription: Writes.\n---\n${body}\n`;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function git(dir: string, ...args: string[]): string {
  const identity = ['-c', 'user.name=Draft', '-c', 'user.email=draft@openknowledge.local'];
  return execFileSync('git', ['-C', dir, ...identity, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  }).trim();
}

function initRepository(dir: string): void {
  git(dir, 'init', '-q', '--initial-branch=main');
  configureTestGitRepository(dir, (args) => git(dir, ...args));
}

function commitDraft(dir: string): string {
  initRepository(dir);
  git(dir, 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', `Only in ${dir}`);
  return git(dir, 'rev-parse', 'HEAD');
}

function install(folders: Readonly<Record<string, 'plain' | 'clone'>>, body = 'Same.') {
  const home = skillCopyFixture();
  const drafts = new Map<string, string>();
  for (const [dir, kind] of Object.entries(folders)) {
    put(join(home, dir, 'SKILL.md'), skillMd(body));
    put(join(home, dir, 'references/guide.md'), 'Guide.');
    if (kind === 'clone') drafts.set(dir, commitDraft(join(home, dir)));
  }
  const at = (dir: string, path = 'SKILL.md') => join(home, dir, path);
  return {
    home,
    at,
    read: (dir: string, path?: string) => readFileSync(at(dir, path), 'utf8'),
    write: (dir: string, text: string) => writeFileSync(at(dir), skillMd(text)),
    expectDraft: (dir: string, from = dir) => {
      expect(existsSync(at(dir, '.git')), `${dir} holds a repository`).toBe(true);
      expect(git(join(home, dir), 'rev-parse', 'HEAD')).toBe(drafts.get(from));
      expect(existsSync(at(dir))).toBe(true);
    },
    draftLate: (dir: string) => drafts.set(dir, commitDraft(join(home, dir))),
    record: (dir: string) =>
      recordSkillPlacement(home, 'writer', {
        path: dir,
        mode: 'copy',
        hash: skillHash(join(home, dir)),
      }),
  };
}

const operationsIn = (home: string) =>
  createMachineSkillOperations(machineCatalog.createMachineSkillCatalog(home));

function deviceRequest(home: string) {
  const { handle } = createDeviceSkillsApi({ home });
  return async (method: string, path: string, body?: object) => {
    const response = await handle(
      new Request(`https://local.example${LOCAL_DEVICE_SKILLS_PATH}/${path}`, {
        method,
        ...(body && {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      }),
    );
    return { status: response?.status, body: await response?.json() };
  };
}

function onceBeforeRemoval(home: string, intervene: () => void): void {
  const catalog = machineCatalog.createMachineSkillCatalog(home);
  let intervened = false;
  const spy = vi.spyOn(machineCatalog, 'createMachineSkillCatalog').mockReturnValueOnce({
    ...catalog,
    removing: (write) =>
      catalog.removing(() => {
        if (!intervened) intervene();
        intervened = true;
        return write();
      }),
  });
  onTestFinished(() => spy.mockRestore());
}

function onceBeforeMoving(folder: string, intervene: () => void) {
  let fired = false;
  const rename = disk.tracedRenameSync;
  const spy = vi.spyOn(disk, 'tracedRenameSync').mockImplementation((from, to) => {
    if (!fired && from === folder) {
      fired = true;
      intervene();
    }
    rename(from, to);
  });
  onTestFinished(() => spy.mockRestore());
}

describe.each(['Global', 'project'] as const)('%s copies with the same text', (scope) => {
  const scan = (home: string) =>
    scope === 'Global' ? scanGlobalInPlaceSkills(home) : scanInPlaceSkills(home);
  const sync = (home: string) =>
    resyncRecordedSkillCopies(home, home, scan(home), scope === 'Global' ? 'global' : 'project');

  test.each(
    (['plain', 'clone'] as const).flatMap((first) =>
      (['the first', 'the second', 'both alike'] as const).map((edited) => ({ first, edited })),
    ),
  )(
    'a $first folder and a clone stay apart after an edit of $edited, and a plain copy follows the first',
    async ({ first, edited }) => {
      const skill = install({ [AGENTS]: first, [CLAUDE]: 'clone', [CODEX]: 'plain' });
      const { home } = skill;
      for (const dir of [CLAUDE, CODEX]) await skill.record(dir);
      expect(scan(home)).toMatchObject([
        { dir: AGENTS, copyDirs: [CODEX], conflictHosts: ['claude'] },
        { dir: CLAUDE, copyDirs: [], conflictHosts: ['codex', 'agents'] },
      ]);
      expect(await sync(home)).toEqual({ refreshed: 0, refused: 0 });

      if (edited !== 'the second') skill.write(AGENTS, 'Edited.');
      if (edited !== 'the first') skill.write(CLAUDE, 'Edited.');
      await sync(home);
      skill.write(AGENTS, 'Edited again.');
      await sync(home);

      expect(skill.read(CLAUDE)).toBe(skillMd(edited === 'the first' ? 'Same.' : 'Edited.'));
      expect(skill.read(CODEX)).toBe(skillMd('Edited again.'));
      skill.expectDraft(CLAUDE);
      if (first === 'clone') skill.expectDraft(AGENTS);
    },
  );
});

test('a clone and the plain copies of it stay one Global skill', async () => {
  const skill = install({ [AGENTS]: 'clone', [CLAUDE]: 'plain' }, 'Run /writer.');
  const request = deviceRequest(skill.home);
  put(join(skill.home, '.agents/skills/caller/SKILL.md'), skillMd('Run /writer.', 'caller'));
  const save = { frontmatter: { description: 'Writes.' }, body: 'Run /writer first.\n' };
  expect(await request('PUT', 'writer', save)).toMatchObject({
    status: 200,
    body: { hosts: ['agents', 'claude'], forks: [] },
  });
  expect(skill.read(CLAUDE)).toBe(skill.read(AGENTS));
  expect(existsSync(skill.at(CLAUDE, '.git'))).toBe(false);

  expect(await request('POST', 'writer/duplicate', { toName: 'second' })).toMatchObject({
    status: 201,
  });
  expect(existsSync(join(skill.home, '.agents/skills/second/.git'))).toBe(false);

  expect(await request('POST', 'writer/rename', { toName: 'editor' })).toMatchObject({
    status: 200,
    body: { hosts: ['agents', 'claude'], forks: [] },
  });
  expect(existsSync(skill.at(CLAUDE))).toBe(false);
  skill.expectDraft('.agents/skills/editor', AGENTS);
  expect(skill.read('.agents/skills/caller')).toContain('Run /editor.');
  expect(await request('DELETE', 'editor')).toMatchObject({ status: 200 });
});

describe('a plain Global copy and a clone with the same text', () => {
  const pair = () => install({ [AGENTS]: 'plain', [CLAUDE]: 'clone' });

  test('are listed as forks and deleted only by host', async () => {
    const skill = pair();
    const request = deviceRequest(skill.home);
    expect(await request('GET', 'writer')).toMatchObject({
      body: { hosts: ['agents'], forks: [{ host: 'claude' }] },
    });
    expect(await request('DELETE', 'writer')).toMatchObject({
      status: 409,
      body: { code: 'SKILL_FORKED' },
    });
    expect(await request('DELETE', 'writer?host=agents')).toMatchObject({ status: 200 });
    expect(existsSync(skill.at(AGENTS))).toBe(false);
    skill.expectDraft(CLAUDE);
    expect(await request('DELETE', 'writer?host=claude')).toMatchObject({ status: 200 });
    expect(existsSync(skill.at(CLAUDE))).toBe(false);
  });

  test.each(['agents', 'claude'])('resolve to the %s copy', async (keep) => {
    const skill = pair();
    expect(await deviceRequest(skill.home)('POST', 'writer/resolve-fork', { keep })).toMatchObject({
      status: 200,
      body: { hosts: ['agents', 'claude'], forks: [] },
    });
    expect(lstatSync(join(skill.home, CLAUDE)).isSymbolicLink()).toBe(true);
    if (keep === 'claude') skill.expectDraft(AGENTS, CLAUDE);
    else expect(existsSync(skill.at(AGENTS, '.git'))).toBe(false);
  });

  test.each<[string, (home: string, moveAside: () => void) => Promise<{ status?: number }>]>([
    [
      'a delete of the agents copy',
      (home, moveAside) => {
        onceBeforeRemoval(home, moveAside);
        return deviceRequest(home)('DELETE', 'writer?host=agents');
      },
    ],
    [
      'a resolve that keeps the agents copy',
      (home, moveAside) => {
        onceBeforeRemoval(home, moveAside);
        return deviceRequest(home)('POST', 'writer/resolve-fork', { keep: 'agents' });
      },
    ],
    [
      'an operation without a host',
      async (home, moveAside) => {
        const removed = await operationsIn(home).deleteSkill('writer', undefined, {
          onStage: (stage) => stage === 'check' && moveAside(),
        });
        return { status: removed.ok ? 200 : removed.status };
      },
    ],
  ])('%s leaves the clone when the agents folder is moved away first', async (_what, remove) => {
    const skill = pair();
    const parked = join(skill.home, 'parked');
    const answer = await remove(skill.home, () => renameSync(join(skill.home, AGENTS), parked));
    expect(answer.status).toBe(409);
    expect(readFileSync(join(parked, 'SKILL.md'), 'utf8')).toBe(skillMd('Same.'));
    skill.expectDraft(CLAUDE);
  });

  test.each<[string, string, (home: string, parked: string) => void, string]>([
    [
      'the chosen folder gives way to a clone',
      'agents',
      (home, parked) => {
        renameSync(join(home, AGENTS), parked);
        renameSync(join(home, CLAUDE), join(home, AGENTS));
      },
      AGENTS,
    ],
    [
      'the folder to keep is moved away',
      'claude',
      (home, parked) => renameSync(join(home, AGENTS), parked),
      CLAUDE,
    ],
  ])('a removal stops when %s after its first check', async (_what, host, change, clone) => {
    const skill = pair();
    const operations = operationsIn(skill.home);
    const removed = await operations.deleteSkill('writer', host, {
      kept: host === 'claude' ? operations.selectFolder('writer', 'agents') : undefined,
      onStage: (stage) => stage === 'set-aside' && change(skill.home, join(skill.home, 'parked')),
    });
    expect(removed).toMatchObject({ ok: false, status: 409 });
    skill.expectDraft(clone, CLAUDE);
  });

  test('a rename without a host changes references in other skills and nothing in the clone', async () => {
    const skill = install({ [AGENTS]: 'plain', [CLAUDE]: 'clone' }, 'Run /writer.');
    const packaged = 'references/node_modules/pkg/notes.md';
    for (const dir of [AGENTS, CLAUDE]) put(skill.at(dir, packaged), 'Run /writer.');
    put(join(skill.home, '.agents/skills/caller/SKILL.md'), skillMd('Run /writer.', 'caller'));

    expect(await operationsIn(skill.home).renameSkill('writer', 'editor', {})).toMatchObject({
      ok: true,
      bookkeepingFailures: [],
    });

    expect(skill.read('.agents/skills/caller')).toContain('Run /editor.');
    expect(skill.read('.agents/skills/editor')).toContain('Run /editor.');
    expect(skill.read('.agents/skills/editor', packaged)).toBe('Run /writer.');
    expect(skill.read(CLAUDE)).toBe(skillMd('Run /writer.'));
    expect(skill.read(CLAUDE, packaged)).toBe('Run /writer.');
    expect(existsSync(join(skill.home, '.claude/skills/editor'))).toBe(false);
    skill.expectDraft(CLAUDE);
  });
});

test.each<[string, (home: string, edit: () => void) => Promise<unknown>]>([
  [
    'refreshed',
    (home, edit) => {
      edit();
      return resyncRecordedSkillCopies(home, home, scanGlobalInPlaceSkills(home), 'global');
    },
  ],
  ['removed by a rename', (home) => operationsIn(home).renameSkill('writer', 'editor', {})],
  ['replaced with a link', (home) => operationsIn(home).moveToAgents('writer')],
  [
    'replaced with a link by a projection',
    async (home) =>
      projectInPlaceSkill({
        canonicalAbs: join(home, AGENTS),
        canonicalHash: skillHash(join(home, AGENTS)),
        canonicalRootRel: '.agents/skills',
        name: 'writer',
        cwd: home,
        targets: ['claude'],
        mode: 'link',
        convertCopies: true,
      }),
  ],
  ['deleted with its skill', (home) => operationsIn(home).deleteSkill('writer')],
])(
  'a plain copy that becomes a repository just before it is %s is put back',
  async (_how, change) => {
    const skill = install({ [AGENTS]: 'plain', [CLAUDE]: 'plain' });
    await skill.record(CLAUDE);
    const intervene = vi.fn(() => skill.draftLate(CLAUDE));
    onceBeforeMoving(join(skill.home, CLAUDE), intervene);
    await change(skill.home, () => skill.write(AGENTS, 'Edited.'));
    expect(intervene).toHaveBeenCalledTimes(1);
    expect(skill.read(CLAUDE)).toBe(skillMd('Same.'));
    skill.expectDraft(CLAUDE);
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a copy that cannot be read once it is set aside is put back',
  async () => {
    const skill = install({ [AGENTS]: 'plain', [CLAUDE]: 'plain' });
    onceBeforeMoving(join(skill.home, CLAUDE), () =>
      chmodSync(skill.at(CLAUDE, 'references/guide.md'), 0o000),
    );
    expect(await operationsIn(skill.home).moveToAgents('writer')).toMatchObject({ ok: false });
    expect(skill.read(CLAUDE)).toBe(skillMd('Same.'));
  },
);

test.each<[string, (home: string) => Promise<unknown>]>([
  ['replaced with a link', (home) => operationsIn(home).moveToAgents('writer')],
  ['deleted with its skill', (home) => operationsIn(home).deleteSkill('writer')],
])(
  'a copy whose SKILL.md link gives way to an edited file just before it is %s is put back',
  async (_how, change) => {
    const skill = install({ [AGENTS]: 'plain', [CLAUDE]: 'plain' });
    for (const dir of [AGENTS, CLAUDE]) {
      renameSync(skill.at(dir), skill.at(dir, 'manifest.md'));
      symlinkSync('manifest.md', skill.at(dir), 'file');
    }
    const intervene = vi.fn(() => {
      rmSync(skill.at(CLAUDE));
      skill.write(CLAUDE, 'Edited.');
    });
    onceBeforeMoving(join(skill.home, CLAUDE), intervene);
    expect(await change(skill.home)).toMatchObject({ ok: false, status: 409 });
    expect(intervene).toHaveBeenCalledTimes(1);
    expect(skill.read(CLAUDE)).toBe(skillMd('Edited.'));
    expect(skill.read(AGENTS)).toBe(skillMd('Same.'));
  },
);

test('copies whose SKILL.md links into their own folder by absolute path can be linked and deleted', async () => {
  const skill = install({ [AGENTS]: 'plain', [CLAUDE]: 'plain', [CODEX]: 'plain' });
  for (const dir of [AGENTS, CLAUDE, CODEX]) {
    renameSync(skill.at(dir), skill.at(dir, 'manifest.md'));
    symlinkSync(skill.at(dir, 'manifest.md'), skill.at(dir), 'file');
  }
  const operations = operationsIn(skill.home);
  expect(await operations.moveToAgents('writer')).toEqual({ ok: true });
  expect(lstatSync(join(skill.home, CLAUDE)).isSymbolicLink()).toBe(true);

  rmSync(join(skill.home, CLAUDE));
  mkdirSync(join(skill.home, CLAUDE));
  put(skill.at(CLAUDE, 'references/guide.md'), 'Guide.');
  put(skill.at(CLAUDE, 'manifest.md'), skillMd('Same.'));
  symlinkSync(skill.at(CLAUDE, 'manifest.md'), skill.at(CLAUDE), 'file');
  const ifMissing = () => new Error('No skill to delete.');
  expect(await operations.deleteSkill('writer', undefined, { ifMissing })).toMatchObject({
    ok: true,
    existed: true,
  });
  for (const dir of [AGENTS, CLAUDE, CODEX]) expect(existsSync(skill.at(dir))).toBe(false);
});

test('delete with If-Match refuses when a linked SKILL.md becomes dangling before staging', async () => {
  const skill = install({ [AGENTS]: 'plain' });
  renameSync(skill.at(AGENTS), skill.at(AGENTS, 'manifest.md'));
  symlinkSync(skill.at(AGENTS, 'manifest.md'), skill.at(AGENTS), 'file');
  const ifMissing = () => new Error('No skill to delete.');
  const operations = operationsIn(skill.home);
  await expect(
    operations.deleteSkill('writer', undefined, {
      ifMissing,
      onStage: (stage) => {
        if (stage === 'set-aside') rmSync(skill.at(AGENTS, 'manifest.md'));
      },
    }),
  ).rejects.toThrow('No skill to delete.');
  expect(existsSync(skill.at(AGENTS, 'references/guide.md'))).toBe(true);
});

test('a repository in the folder of a built-in skill is no stale projection', () => {
  const home = skillCopyFixture();
  const name = 'openknowledge';
  const [source, clone, linked, stale] = ['.agents', '.claude', '.cursor', '.codex'].map((root) =>
    join(home, root, 'skills', name),
  ) as [string, string, string, string];
  for (const [dir, body] of [
    [source, 'Current.'],
    [clone, 'Mine.'],
    [linked, 'Older.'],
    [stale, 'Older.'],
  ] as const)
    put(join(dir, 'SKILL.md'), skillMd(body, name));
  const draft = commitDraft(clone);
  symlinkSync(join(home, 'notes'), join(linked, 'notes'), 'dir');
  const input = {
    canonicalAbs: source,
    canonicalHash: skillHash(source),
    canonicalRootRel: '.agents/skills',
    name,
    cwd: home,
    targets: ['claude', 'cursor', 'codex'] as const,
  };
  expect(projectInPlaceSkill(input)).toMatchObject({
    hosts: ['codex'],
    conflicted: ['claude', 'cursor'],
  });
  expect(readFileSync(join(stale, 'SKILL.md'), 'utf8')).toBe(skillMd('Current.', name));
  expect(removeInPlaceSkillCopies(input)).toEqual(['codex']);
  expect(lstatSync(join(linked, 'notes')).isSymbolicLink()).toBe(true);
  expect(git(clone, 'rev-parse', 'HEAD')).toBe(draft);
  expect(readFileSync(join(clone, 'SKILL.md'), 'utf8')).toBe(skillMd('Mine.', name));
});

test('moving to .agents takes a standalone clone along, and neither it nor a rename relocates a linked worktree', async () => {
  const clone = install({ [CLAUDE]: 'clone' });
  put(clone.at(CLAUDE, 'tools/lib/.git'), 'gitdir: ../../.git/modules/lib\n');
  expect(await operationsIn(clone.home).moveToAgents('writer')).toEqual({ ok: true });
  expect(lstatSync(join(clone.home, CLAUDE)).isSymbolicLink()).toBe(true);
  clone.expectDraft(AGENTS, CLAUDE);

  const home = skillCopyFixture();
  const repository = join(home, 'repository');
  put(join(repository, 'SKILL.md'), skillMd('Same.'));
  initRepository(repository);
  git(repository, 'add', 'SKILL.md');
  git(repository, 'commit', '-q', '--no-gpg-sign', '-m', 'Add the skill');
  const worktree = join(home, CLAUDE);
  mkdirSync(dirname(worktree), { recursive: true });
  git(repository, 'worktree', 'add', '--detach', worktree);
  const listed = () => git(repository, 'worktree', 'list', '--porcelain');
  const before = listed();
  expect(await operationsIn(home).moveToAgents('writer')).toMatchObject({
    ok: false,
    status: 400,
    title: expect.stringContaining('git worktree move'),
  });
  expect(await operationsIn(home).renameSkill('writer', 'editor', {})).toMatchObject({
    ok: false,
    status: 400,
    title: expect.stringContaining('git worktree move'),
  });
  expect(listed()).toBe(before);
  expect(existsSync(join(home, AGENTS))).toBe(false);

  put(join(home, AGENTS, 'SKILL.md'), skillMd('Same.'));
  expect(
    await deviceRequest(home)('POST', 'writer/resolve-fork', { keep: 'claude' }),
  ).toMatchObject({ status: 400 });
  expect(readFileSync(join(home, AGENTS, 'SKILL.md'), 'utf8')).toBe(skillMd('Same.'));
  expect(listed()).toBe(before);
  expect(git(worktree, 'status', '--porcelain')).toBe('');
});

const store = '.openknowledge/skills/writer';

test('deleting a skill, once or again, leaves a repository of that name in the old store, which the app does not list', async () => {
  const skill = install({ [store]: 'clone', [AGENTS]: 'plain' });
  const request = deviceRequest(skill.home);
  for (const existed of [true, false]) {
    expect(await request('DELETE', 'writer')).toMatchObject({ status: 200, body: { existed } });
    expect(existsSync(skill.at(AGENTS))).toBe(false);
    skill.expectDraft(store);
  }
});

test('a skill that is a link to its repository in the old store is deleted with it', async () => {
  const skill = install({ [store]: 'clone' });
  mkdirSync(join(skill.home, '.claude/skills'), { recursive: true });
  symlinkSync(join(skill.home, store), join(skill.home, CLAUDE), 'dir');
  expect(await operationsIn(skill.home).deleteSkill('writer')).toMatchObject({
    ok: true,
    existed: true,
  });
  for (const dir of [CLAUDE, store]) expect(existsSync(join(skill.home, dir))).toBe(false);
});

test('an old store skill with its own repository is not removed for a plain copy of it', async () => {
  const skill = install({ [store]: 'clone', [AGENTS]: 'plain' });
  const result = await migrateStoreSkillsInPlace({
    projectDir: skill.home,
    skillsRoot: dirname(join(skill.home, store)),
  });
  expect(result).toEqual({
    migrated: [],
    skipped: [{ name: 'writer', reason: 'target-occupied:.agents/skills (different)' }],
  });
  skill.expectDraft(store);
  expect(skill.read(AGENTS)).toBe(skillMd('Same.'));
});
