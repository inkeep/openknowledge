import { describe, expect, test } from 'vitest';
import { runBrainCommand } from './brain-shell.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

const FILES = {
  '.agents/skills/x/SKILL.md': '# X\n',
  '.agents/skills/y/SKILL.md': '# Y\n',
  'docs/a.md': 'alpha\n',
  'docs/deep/b.md': 'beta\n',
};

const FOLDERS = [
  '',
  '.claude',
  '.agents',
  '.agents/skills',
  '.agents/skills/x',
  '.agents/skills/y',
  'docs',
  'docs/deep',
];

async function exec(command: string, links: Record<string, string> = {}) {
  const store = memoryStore(FILES, FOLDERS, { links });
  return { store, ...(await runBrainCommand({ store, command })) };
}

type Run = Awaited<ReturnType<typeof exec>>;

function linkChanges(run: Run) {
  const catalog = run.changes?.catalog;
  return {
    removed: catalog?.removedSymlinks ?? [],
    renamed: catalog?.renamedSymlinks ?? [],
    created: catalog?.createdSymlinks ?? [],
  };
}

const NONE = { removed: [], renamed: [], created: [] };

describe('ln -s creates links', () => {
  test('a relative and a /project absolute target each stage one link with its relative target', async () => {
    const run = await exec(
      'ln -s ../.agents/skills .claude/skills && ln -s /brain/.agents/skills .claude/skills2 && cat .claude/skills2/x/SKILL.md && readlink .claude/skills2',
    );

    expect(run).toMatchObject({ exitCode: 0, stdout: '# X\n../.agents/skills\n' });
    expect(linkChanges(run)).toEqual({
      ...NONE,
      created: [
        { path: '.claude/skills', target: '../.agents/skills', targetKind: 'folder', hops: 1 },
        { path: '.claude/skills2', target: '../.agents/skills', targetKind: 'folder', hops: 1 },
      ],
    });
    expect(run.refusal).toBeUndefined();
  });

  test('a dangling target is allowed and stages an unknown-kind link', async () => {
    const run = await exec('ln -s missing gone && test -L gone && echo link');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'link\n' });
    expect(run.changes?.catalog.createdSymlinks).toEqual([
      { path: 'gone', target: 'missing', targetKind: 'unknown', hops: 1 },
    ]);
  });

  test.each([
    ['an existing folder', 'ln -s docs .claude'],
    ['an existing link', 'ln -s docs notes'],
    ['a dangling link', 'ln -s docs broken'],
  ])('ln -s onto %s fails with File exists and stages nothing', async (_label, command) => {
    const run = await exec(command, { notes: 'docs', broken: 'missing' });

    expect(run.exitCode).not.toBe(0);
    expect(run.stderr).toContain('File exists');
    expect(linkChanges(run)).toEqual(NONE);
  });

  test.each([
    ['a target outside the brain', 'ln -s ../../outside x', 'outside-brain', 'x'],
    ['an absolute target not under /brain', 'ln -s /etc/passwd x', 'outside-brain', 'x'],
    ['a Windows drive target', 'ln -s C:/Users/x/key x', 'outside-brain', 'x'],
    ['a Windows drive-relative target', 'ln -s C:key x', 'outside-brain', 'x'],
    [
      'a link inside .openknowledge',
      'ln -s docs .openknowledge/x',
      'reserved-path',
      '.openknowledge/x',
    ],
    ['a target inside .openknowledge', 'ln -s .openknowledge/state x', 'reserved-path', 'x'],
    ['a link named like a credentials file', 'ln -s notes/a .env', 'secret-path', '.env'],
    ['a withheld target', 'ln -s .env alias.png', 'secret-path', 'alias.png'],
    [
      'a withheld target above the link',
      'mkdir sub && ln -s ../.env sub/SKILL.md',
      'secret-path',
      'sub/SKILL.md',
    ],
    ['a page named link to a folder', 'ln -s docs page.md', 'symlink-kind-mismatch', 'page.md'],
    [
      'a folder named link to a page',
      'ln -s docs/a.md pagelink',
      'symlink-kind-mismatch',
      'pagelink',
    ],
    [
      'a folder link into its own ancestor',
      'ln -s .. docs/deep/up',
      'symlink-loop',
      'docs/deep/up',
    ],
    ['a link to itself', 'ln -s self self', 'symlink-loop', 'self'],
  ])('ln -s with %s is refused', async (_label, command, code, path) => {
    const run = await exec(command);

    expect(run.exitCode).not.toBe(0);
    expect(run.refusal).toMatchObject({ code, op: 'symlink', path });
    expect(run.changes).toBeUndefined();
  });

  test('a refused loop reads as ELOOP to the agent', async () => {
    const run = await exec('ln -s self self');

    expect(run.stderr).toContain('ELOOP');
  });

  test('a page link to a page is a page link', async () => {
    const run = await exec('ln -s docs/a.md CLAUDE.md && cat CLAUDE.md');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'alpha\n' });
    expect(run.changes?.catalog.createdSymlinks).toEqual([
      { path: 'CLAUDE.md', target: 'docs/a.md', targetKind: 'page', hops: 1 },
    ]);
  });
});

describe('rm and mv of a link act on the link', () => {
  const linked = { '.claude/skills': '../.agents/skills' };

  test.each(['rm .claude/skills', 'rm -r .claude/skills', 'rm -rf .claude/skills'])(
    '%s removes only the link',
    async (command) => {
      const run = await exec(`${command} && ls .agents/skills && ls .claude`, linked);

      expect(run).toMatchObject({ exitCode: 0, stdout: 'x\ny\n' });
      expect(linkChanges(run)).toEqual({ ...NONE, removed: ['.claude/skills'] });
      expect(run.changes?.catalog).toMatchObject({ deletedDocs: [], deletedFolders: [] });
    },
  );

  test('rm of a dangling link removes it', async () => {
    const run = await exec('rm broken', { broken: 'missing' });

    expect(run.exitCode).toBe(0);
    expect(run.changes?.catalog.removedSymlinks).toEqual(['broken']);
  });

  test('rm -rf through a folder link removes the real skill', async () => {
    const run = await exec('rm -rf .claude/skills/x && ls .agents/skills', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: 'y\n' });
    expect(linkChanges(run)).toEqual(NONE);
    expect(run.changes?.catalog).toMatchObject({
      deletedDocs: [{ path: '.agents/skills/x/SKILL.md' }],
      deletedFolders: ['.agents/skills/x'],
    });
  });

  test('mv of a link renames the link', async () => {
    const run = await exec('mv .claude/skills .claude/other && readlink .claude/other', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: '../.agents/skills\n' });
    expect(linkChanges(run)).toEqual({
      ...NONE,
      renamed: [{ from: '.claude/skills', to: '.claude/other' }],
    });
    expect(run.changes?.catalog.renamedFolders).toEqual([]);
  });

  test.each([
    ['mv a/b/link.md link.md', '../../t.md', 'outside-brain', 'link.md'],
    ['mv a/b c', '../../t.md', 'outside-brain', 'c/link.md'],
    ['mv a/b/link.md t.md', 't.md', 'symlink-loop', 't.md'],
    ['mv a/b c', '../c/link.md', 'symlink-loop', 'c/link.md'],
    ['mv a/b/link.md .env', 'missing', 'secret-path', '.env'],
    ['mv a/b/link.md link.md', '__file__/state', 'reserved-path', 'link.md'],
    [
      'mkdir -p .config/gh && mv a/b .config/gh/c',
      '../hosts.yml',
      'secret-path',
      '.config/gh/c/link.md',
    ],
  ])('%s refuses a relocated link to %s', async (command, target, code, path) => {
    const run = await exec(command, { 'a/b/link.md': target });

    expect(run.exitCode).not.toBe(0);
    expect(run.refusal).toMatchObject({ code, op: 'rename', path });
    expect(run.changes).toBeUndefined();
  });

  test('a folder move that would form a cycle leaves both links in place', async () => {
    const run = await exec('mv a/b c || readlink a/b/link.md a/b/peer.md', {
      'a/b/link.md': '../c/peer.md',
      'a/b/peer.md': 'link.md',
    });

    expect(run.refusal).toMatchObject({ code: 'symlink-loop', op: 'rename' });
    expect(run.stdout).toBe('../c/peer.md\nlink.md\n');
    expect(run.changes).toBeUndefined();
  });

  test.each([
    ['mv a/b/link.md docs/deep/link.md', 'docs/deep/link.md'],
    ['mv a/b docs/c', 'docs/c/link.md'],
  ])('%s resolves the unchanged target from the new parent', async (command, path) => {
    const run = await exec(`${command} && readlink ${path} && cat ${path}`, {
      'a/b/link.md': '../a.md',
    });

    expect(run).toMatchObject({ exitCode: 0, stdout: '../a.md\nalpha\n' });
  });

  test('a folder move onto a folder that holds only a link fails and keeps the link', async () => {
    const run = await exec('mv docs/deep a || readlink a/deep/l', {
      'a/deep/l': '../../docs/a.md',
    });

    expect(run.stderr).toContain('ENOTEMPTY: directory not empty');
    expect(run.stdout).toBe('../../docs/a.md\n');
    expect(run.changes?.catalog).toMatchObject({ deletedFolders: [], renamedFolders: [] });
  });

  test('ln -sfn re-points a link as a remove and a create', async () => {
    const run = await exec('ln -sfn ../docs .claude/skills && ls .claude/skills', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: 'a.md\ndeep\n' });
    expect(linkChanges(run)).toEqual({
      ...NONE,
      removed: ['.claude/skills'],
      created: [{ path: '.claude/skills', target: '../docs', targetKind: 'folder', hops: 1 }],
    });
  });

  test('a link carried by a folder move or removed with its folder stages no link change', async () => {
    const moved = await exec('mv .claude .claude2 && readlink .claude2/skills', linked);
    const removed = await exec('rm -r .claude', linked);

    expect(moved).toMatchObject({ exitCode: 0, stdout: '../.agents/skills\n' });
    expect(linkChanges(moved)).toEqual(NONE);
    expect(moved.changes?.catalog.renamedFolders).toEqual([{ from: '.claude', to: '.claude2' }]);
    expect(removed.exitCode).toBe(0);
    expect(linkChanges(removed)).toEqual(NONE);
    expect(removed.changes?.catalog.deletedFolders).toEqual(['.claude']);
  });

  test('a folder whose name differs from a link only in case is refused as a clash', async () => {
    const run = await exec('mkdir .claude/SKILLS', linked);

    expect(run.exitCode).not.toBe(0);
    expect(run.refusal).toMatchObject({ code: 'case-clash', path: '.claude/SKILLS' });
  });

  test('cp -r copies a link under the source folder as a link with the same target', async () => {
    const run = await exec('cp -r .claude backup && readlink backup/skills', linked);

    expect(run).toMatchObject({ exitCode: 0, stdout: '../.agents/skills\n' });
    expect(linkChanges(run).created).toEqual([
      { path: 'backup/skills', target: '../.agents/skills', targetKind: 'folder', hops: 1 },
    ]);
  });
});

describe('a link is judged on its resolution after every link change in the batch', () => {
  test.each([
    [
      'an escape formed by a later link',
      'mkdir -p a/b top && ln -s a/b/gh/../../t x && ln -s ../../top a/b/gh',
      {},
      'outside-brain',
      'x',
    ],
    [
      'an escape formed for a stored link',
      'mkdir -p a/b top && ln -s ../../top a/b/gh',
      { x: 'a/b/gh/../../t' },
      'outside-brain',
      'x',
    ],
    [
      'an escape formed by a new folder',
      'mkdir missing',
      { hop: 'missing', s: 'hop/../../x' },
      'outside-brain',
      's',
    ],
    [
      'an escape through a link to a missing folder',
      'ln -s missing hop && ln -s hop/../../x s',
      {},
      'outside-brain',
      's',
    ],
    [
      'an escape climbing from a stored link reached through a link to a missing folder',
      'ln -s missing hop && ln -s hop/../d/e/via/../../x s',
      { 'd/e/via': '../../docs' },
      'outside-brain',
      's',
    ],
    [
      'a withheld target formed by a later link',
      'mkdir -p .config/gh && ln -s y/hosts.yml x && ln -s .config/gh y',
      {},
      'secret-path',
      'x',
    ],
    [
      'a withheld target formed for a stored link',
      'mkdir -p .config/gh && ln -s .config/gh y',
      { x: 'y/hosts.yml' },
      'secret-path',
      'x',
    ],
    [
      'a reserved target formed by a new folder',
      'mkdir docs/more',
      { y: 'docs/more', x: 'y/../../__file__/s' },
      'reserved-path',
      'x',
    ],
    [
      'a reserved target through a link to a missing folder',
      'ln -s missing hop && ln -s hop/../__file__/s x',
      {},
      'reserved-path',
      'x',
    ],
    [
      'a kind mismatch formed by a new folder',
      'mkdir thing',
      { 'page.md': 'thing' },
      'symlink-kind-mismatch',
      'page.md',
    ],
    [
      'a kind mismatch formed at a stored link target the command replaces with a folder',
      'rm docs/a.md && mkdir docs/a.md',
      { 'page.md': 'docs/a.md' },
      'symlink-kind-mismatch',
      'page.md',
    ],
    [
      'a kind mismatch formed past a stored link to a missing folder and a stored link',
      'rm docs/a.md && mkdir docs/a.md',
      { hop: 'missing', d: 'docs', 'page.md': 'hop/../d/a.md' },
      'symlink-kind-mismatch',
      'page.md',
    ],
    [
      'a kind mismatch through a link to a missing folder',
      'ln -s missing hop && ln -s hop/../docs page.md',
      {},
      'symlink-kind-mismatch',
      'page.md',
    ],
    [
      'a kind mismatch through a link to a missing folder and then a stored link',
      'ln -s missing hop && ln -s hop/../d page.md',
      { d: 'docs' },
      'symlink-kind-mismatch',
      'page.md',
    ],
    [
      'an ancestor loop through a link to a missing folder',
      'ln -s missing hop && ln -s hop/.. s',
      {},
      'symlink-loop',
      's',
    ],
    [
      'an ancestor loop formed for a stored link',
      'ln -s docs e',
      { 'docs/l': '../e' },
      'symlink-loop',
      'docs/l',
    ],
  ])('%s is refused', async (_label, command, links, code, path) => {
    const run = await exec(command, links);

    expect(run.exitCode).not.toBe(0);
    expect(run.refusal).toMatchObject({ code, path });
    expect(run.changes).toBeUndefined();
  });

  test('links created before the link they resolve through commit when the result is admissible', async () => {
    const run = await exec('ln -s y/a.md x.md && ln -s docs y && cat x.md');

    expect(run).toMatchObject({ exitCode: 0, stdout: 'alpha\n' });
    expect(linkChanges(run).created.map(({ path }) => path)).toEqual(['x.md', 'y']);
  });

  test('a link through a missing folder that climbs back inside the brain commits', async () => {
    const run = await exec('ln -s missing hop && ln -s hop/../elsewhere s');

    expect(run.exitCode).toBe(0);
    expect(run.refusal).toBeUndefined();
    expect(linkChanges(run).created.map(({ path }) => path)).toEqual(['hop', 's']);
  });

  test('a link through a missing folder lands where a stored link it climbs out of leads', async () => {
    const run = await exec('ln -s missing hop && ln -s hop/../via/.. s', { via: 'docs/deep' });

    expect(run.exitCode).toBe(0);
    expect(run.refusal).toBeUndefined();
    expect(run.changes?.symlinkScopePaths).toContainEqual({
      path: 'docs',
      link: { path: 's', target: 'hop/../via/..' },
    });
  });

  test('a command that changes no link records no read misses for stored dangling links', async () => {
    const run = await exec('cat docs/a.md', {
      broken: 'missing/page.md',
      through: 'broken/../../gone/x.md',
    });

    expect(run).toMatchObject({ exitCode: 0, stdout: 'alpha\n', missed: [], missedMore: false });
  });

  test.each([
    ['a link the command creates', 'ln -s via/later.md shortcut && ln -s docs via', {}],
    ['a stored link the command re-resolves', 'ln -s docs via', { shortcut: 'via/later.md' }],
  ])(
    '%s records a read miss at the landing that decides its kind',
    async (_label, command, links) => {
      const run = await exec(command, links);

      expect(run.exitCode).toBe(0);
      expect(run.missed).toContain('docs/later.md');
    },
  );

  test.each([
    ['an escape', { old: '../outside' }],
    ['a kind mismatch', { 'page.md': 'docs' }],
  ])(
    'a stored link with %s the batch leaves unchanged does not block it',
    async (_label, links) => {
      const run = await exec('mkdir fresh', links);

      expect(run.exitCode).toBe(0);
      expect(run.refusal).toBeUndefined();
      expect(run.changes?.catalog.createdFolders).toEqual(['fresh']);
    },
  );
});
