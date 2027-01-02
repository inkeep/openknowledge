import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as disk from './fs-traced.ts';
import { scanGlobalInPlaceSkills } from './in-place-skills.ts';
import { copyManagedSkillDir } from './managed-skill-copy.ts';
import { skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { canSurrenderSkillCopyAt } from './skill-folder-ownership.ts';
import { inspectSkillPathEntry } from './skill-path-entry.ts';
import { recordSkillPlacement, resyncRecordedSkillCopies } from './skill-placements.ts';

const skillMd = (body: string) => `---\nname: writer\ndescription: Writes.\n---\n${body}\n`;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function twoFolders() {
  const home = skillCopyFixture();
  const source = join(home, '.agents/skills/writer');
  const copy = join(home, '.claude/skills/writer');
  put(join(home, 'shared.md'), 'Shared.');
  for (const dir of [source, copy]) {
    put(join(dir, 'SKILL.md'), skillMd('Same.'));
    put(join(dir, 'references/guide.md'), 'Guide.');
  }
  return { home, source, copy };
}

type Folders = ReturnType<typeof twoFolders>;

test.each<[string, (folders: Folders) => void]>([
  ['a Git repository', ({ copy }) => put(join(copy, '.git/HEAD'), 'ref: refs/heads/draft')],
  ['the .git file of a worktree', ({ copy }) => put(join(copy, '.git'), 'gitdir: /repo/w')],
  ['a link named .git', ({ home, copy }) => symlinkSync(join(home, 'repo'), join(copy, '.git'))],
  ['a repository further down', ({ copy }) => put(join(copy, 'tools/sub/.git/HEAD'), 'ref: x')],
  ['installed packages', ({ copy }) => put(join(copy, 'scripts/node_modules/p/index.js'), 'x')],
  ['a link to packages', ({ home, copy }) => symlinkSync(home, join(copy, 'node_modules'))],
  ['a link the source lacks', ({ copy }) => symlinkSync('SKILL.md', join(copy, 'notes.md'))],
  [
    'a link the source has elsewhere',
    ({ home, source, copy }) => {
      symlinkSync('references/guide.md', join(source, 'notes.md'));
      symlinkSync(join(home, 'shared.md'), join(copy, 'notes.md'));
    },
  ],
  [
    'a broken link, though the source has the same one',
    ({ source, copy }) => {
      for (const dir of [source, copy]) symlinkSync('missing', join(dir, 'docs'));
    },
  ],
  [
    'a link loop, though the source has the same one',
    ({ source, copy }) => {
      for (const dir of [source, copy]) symlinkSync('loop', join(dir, 'loop'));
    },
  ],
])('a folder that holds %s is no replaceable copy', (_what, arrange) => {
  const folders = twoFolders();
  expect(canSurrenderSkillCopyAt(folders.source, folders.copy)).toBe(true);
  arrange(folders);
  expect(canSurrenderSkillCopyAt(folders.source, folders.copy)).toBe(false);
});

test.each<[string, (folders: Folders) => void]>([
  ['a file named node_modules', ({ copy }) => put(join(copy, 'node_modules'), 'a note')],
  [
    'nothing, while the source holds a repository, packages and links',
    ({ source }) => {
      put(join(source, '.git/HEAD'), 'ref: refs/heads/main');
      put(join(source, 'node_modules/p/index.js'), 'x');
      symlinkSync('editor-lock', join(source, '.#SKILL.md'));
    },
  ],
  [
    'the links of the source, each into its own folder',
    ({ source, copy }) => {
      symlinkSync(join(source, 'references/guide.md'), join(source, 'guide.md'));
      symlinkSync('references/guide.md', join(copy, 'guide.md'));
    },
  ],
  [
    'the links of the source to a shared file',
    ({ home, source, copy }) => {
      symlinkSync(join(home, 'shared.md'), join(source, 'shared.md'));
      symlinkSync('../../../shared.md', join(copy, 'shared.md'));
    },
  ],
  [
    'the links of the source, one of them up from a linked folder',
    ({ home, source, copy }) => {
      put(join(home, 'library/more.md'), 'More.');
      mkdirSync(join(home, 'library/shared'));
      symlinkSync(join(home, 'library/shared'), join(source, 'shared'), 'dir');
      symlinkSync('shared/../more.md', join(source, 'more.md'), 'file');
      symlinkSync('../../../library/shared', join(copy, 'shared'), 'dir');
      symlinkSync('../../../library/more.md', join(copy, 'more.md'), 'file');
    },
  ],
  [
    'a link into the source, as earlier versions copied its own links',
    ({ source, copy }) => {
      symlinkSync('references/guide.md', join(source, 'guide.md'));
      symlinkSync(join(source, 'references/guide.md'), join(copy, 'guide.md'));
    },
  ],
])('a folder that holds %s is a replaceable copy', (_what, arrange) => {
  const folders = twoFolders();
  arrange(folders);
  expect(canSurrenderSkillCopyAt(folders.source, folders.copy)).toBe(true);
});

test('links into the skill folder match when its home is reached through a link', () => {
  const { home } = twoFolders();
  const alias = join(skillCopyFixture(), 'home');
  symlinkSync(home, alias, 'dir');
  const [source, copy] = ['.agents', '.claude'].map((root) => {
    const dir = join(alias, root, 'skills/writer');
    symlinkSync(join(dir, 'references/guide.md'), join(dir, 'guide.md'));
    return dir;
  }) as [string, string];
  expect(canSurrenderSkillCopyAt(source, copy)).toBe(true);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a folder that cannot be read in full is no replaceable copy, and an entry that cannot be looked at is not absent',
  () => {
    const { source, copy } = twoFolders();
    const hidden = join(copy, 'hidden');
    mkdirSync(hidden);
    chmodSync(hidden, 0o000);
    expect(canSurrenderSkillCopyAt(source, copy)).toBe(false);
    chmodSync(hidden, 0o755);

    const hash = skillHash(source);
    chmodSync(dirname(copy), 0o000);
    expect(inspectSkillPathEntry(copy, source, hash)).toEqual({ kind: 'other' });
    const link = join(dirname(source), 'linked');
    symlinkSync(copy, link, 'dir');
    expect(inspectSkillPathEntry(link, source, hash)).toEqual({ kind: 'other' });
    chmodSync(dirname(copy), 0o755);
  },
);

test.each(['a first copy', 'a refreshed copy'])(
  '%s leaves out the repository and packages of its source, also where links are refused',
  async (kind) => {
    const { home, source, copy } = twoFolders();
    await recordSkillPlacement(home, 'writer', {
      path: '.claude/skills/writer',
      mode: 'copy',
      hash: skillHash(copy),
    });
    put(join(source, '.git/HEAD'), 'ref: refs/heads/draft');
    put(join(source, 'references/node_modules/p/index.js'), 'x');
    put(join(home, 'elsewhere/.git/HEAD'), 'ref: refs/heads/other');
    put(join(home, 'elsewhere/note.md'), 'Note.');
    symlinkSync('.git', join(source, 'metadata'), 'dir');
    symlinkSync('.git/HEAD', join(source, 'branch'), 'file');
    symlinkSync(join(home, 'elsewhere/.git'), join(source, 'other-metadata'), 'dir');
    symlinkSync(join(home, 'elsewhere'), join(source, 'elsewhere'), 'dir');
    writeFileSync(join(source, 'SKILL.md'), skillMd('Changed.'));
    const spy = vi.spyOn(disk, 'tracedSymlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('Symlink refused'), { code: 'EPERM' });
    });
    let target = copy;
    try {
      if (kind === 'a first copy') {
        target = join(home, '.codex/skills/writer');
        mkdirSync(dirname(target), { recursive: true });
        copyManagedSkillDir({ source, destination: target });
      } else
        expect(
          await resyncRecordedSkillCopies(home, home, scanGlobalInPlaceSkills(home), 'global'),
        ).toEqual({ refreshed: 1, refused: 0 });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const copied = readdirSync(target, { recursive: true, encoding: 'utf8' });
    expect(copied.map((path) => path.split(sep).join('/')).sort()).toEqual([
      'SKILL.md',
      'elsewhere',
      'elsewhere/note.md',
      'references',
      'references/guide.md',
    ]);
    expect(readFileSync(join(target, 'SKILL.md'), 'utf8')).toBe(skillMd('Changed.'));
  },
);

test.each<[string, (folders: Folders) => string]>([
  [
    'its SKILL.md',
    ({ source, copy }) => {
      for (const dir of [source, copy]) put(join(dir, 'manifest.md'), skillMd('Same.'));
      rmSync(join(copy, 'SKILL.md'));
      symlinkSync('manifest.md', join(copy, 'SKILL.md'), 'file');
      return 'SKILL.md';
    },
  ],
  [
    'a file of its own, where the source links to another one',
    ({ home, source, copy }) => {
      put(join(home, 'mine.md'), 'Mine.');
      symlinkSync(join(home, 'shared.md'), join(source, 'note.md'), 'file');
      symlinkSync(join(home, 'mine.md'), join(copy, 'note.md'), 'file');
      return 'note.md';
    },
  ],
  [
    'a broken link that the source has too',
    ({ source, copy }) => {
      for (const dir of [source, copy]) symlinkSync('missing', join(dir, 'docs'));
      return 'docs';
    },
  ],
  [
    'a shared file, where new links are refused',
    ({ home, source, copy }) => {
      for (const dir of [source, copy]) symlinkSync(join(home, 'shared.md'), join(dir, 'note.md'));
      vi.spyOn(disk, 'tracedSymlinkSync').mockImplementation(() => {
        throw Object.assign(new Error('Symlink refused'), { code: 'EPERM' });
      });
      return 'note.md';
    },
  ],
])('a refresh keeps the copy whose link to %s it would lose', async (_what, arrange) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const folders = twoFolders();
  const { home, source, copy } = folders;
  const link = arrange(folders);
  const target = readlinkSync(join(copy, link));
  const hash = skillHash(copy);
  await recordSkillPlacement(home, 'writer', { path: '.claude/skills/writer', mode: 'copy', hash });
  writeFileSync(join(source, 'references/guide.md'), 'Changed.');
  expect(
    await resyncRecordedSkillCopies(home, home, scanGlobalInPlaceSkills(home), 'global'),
  ).toEqual({ refreshed: 0, refused: 1 });
  expect(readlinkSync(join(copy, link))).toBe(target);
  expect(skillHash(copy)).toBe(hash);
});

test('a copy made where links work has no link into what it leaves out', () => {
  const { home, source } = twoFolders();
  put(join(source, 'node_modules/p/index.js'), 'x');
  symlinkSync('node_modules/p/index.js', join(source, 'run.js'), 'file');
  symlinkSync('references/guide.md', join(source, 'guide.md'), 'file');
  const target = join(home, '.codex/skills/writer');
  mkdirSync(dirname(target), { recursive: true });
  copyManagedSkillDir({ source, destination: target });
  expect(existsSync(join(target, 'node_modules'))).toBe(false);
  expect(readdirSync(target)).not.toContain('run.js');
  expect(realpathSync(join(target, 'guide.md'))).toBe(join(target, 'references/guide.md'));
});
