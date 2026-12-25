import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { runningAsRoot } from '../../../../test-support/capabilities.test-helper.ts';
import {
  describeGitReadRefusal,
  type GitSearch,
  haveGitPathsChanged,
  inheritedGitSearch,
  inspectGitFolder,
  isWindowsNetworkPath,
} from './git-pointer.ts';

const fileSystem = await vi.hoisted(async () => {
  const { NetworkShareWatch } = await import(
    '../../../../test-support/network-share-watch.test-helper.ts'
  );
  return { watch: new NetworkShareWatch(), mountedAt: '', keptEntries: new Map<string, unknown>() };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const watched = fileSystem.watch.files(actual);
  return {
    ...actual,
    ...watched,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) =>
      fileSystem.keptEntries.get(String(args[0])) ??
      watched.lstatSync(...args)) as typeof actual.lstatSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      const stats = watched.statSync(...args);
      const { mountedAt } = fileSystem;
      if (stats && mountedAt !== '' && String(args[0]).startsWith(mountedAt))
        Object.assign(stats, { dev: -1 });
      return stats;
    }) as typeof actual.statSync,
  };
});

test.each([
  '//server/share/repo',
  '\\\\server\\share\\repo',
  '/\\server/share/repo',
  '\\/server/share/repo',
  '\\\\?\\UNC\\server\\share\\repo',
  '\\\\?\\C:\\repo',
  '\\\\.\\pipe\\repo',
  '\\??\\UNC\\server\\share\\repo',
])('%s is a Windows network or device path', (path) => {
  expect(isWindowsNetworkPath(path)).toBe(true);
});

test.each([
  '',
  '/srv/repo/.git',
  '\\repo\\.git',
  'C:\\repo\\.git',
  'C:/repo//.git',
  '../../.git/worktrees/notes',
  '..\\..\\.git\\worktrees\\notes',
  '~/.config/git/ignore',
  '/??notes/.git',
])('%j is not a Windows network or device path', (path) => {
  expect(isWindowsNetworkPath(path)).toBe(false);
});

describe('inspectGitFolder', () => {
  const NETWORK = '//server.invalid/share';
  const MEBIBYTE = 1024 * 1024;

  let root = '';
  let folder = '';

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-git-pointer-')));
    folder = join(root, 'handbook');
    mkdirSync(folder);
    for (const name of Object.keys(process.env)) {
      if (/^GIT_/i.test(name)) vi.stubEnv(name, undefined);
    }
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'no-gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('USERPROFILE', join(root, 'home'));
    fileSystem.watch.clear();
  });

  const { platform } = process;

  afterEach(() => {
    vi.unstubAllEnvs();
    fileSystem.mountedAt = '';
    fileSystem.keptEntries.clear();
    Object.defineProperty(process, 'platform', { value: platform });
    rmSync(root, { recursive: true, force: true });
    expect(fileSystem.watch.reachedShare).toEqual([]);
  });

  function useWindowsRules(): void {
    Object.defineProperty(process, 'platform', { value: 'win32' });
  }

  function inspect(search: GitSearch = {}, from = folder) {
    return inspectGitFolder(from, { ceilings: dirname(root), ...search });
  }

  function refusalOf(search?: GitSearch) {
    return inspect(search).refusal;
  }

  function isRefused(search?: GitSearch): boolean {
    return refusalOf(search) !== null;
  }

  function write(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }

  function gitDirectory(path: string): string {
    for (const name of ['objects', 'refs']) mkdirSync(join(path, name), { recursive: true });
    write(join(path, 'HEAD'), 'ref: refs/heads/main\n');
    write(join(path, 'config'), '[core]\n\trepositoryformatversion = 0\n');
    return path;
  }

  function repositoryWith(files: Readonly<Record<string, string>>): void {
    const gitDir = gitDirectory(join(folder, '.git'));
    for (const [name, content] of Object.entries(files)) write(join(gitDir, name), content);
  }

  function gitFindsRepository(from: string, ceilings?: string): boolean {
    const { error, status } = spawnSync('git', ['-C', from, 'rev-parse', '--git-dir'], {
      env: { ...process.env, GIT_CEILING_DIRECTORIES: ceilings },
    });
    if (error !== undefined) throw error;
    return status === 0;
  }

  const setting = (section: string, key: string, value: string) =>
    `[${section}]\n\t${key} = ${value}\n`;

  test.each<[string, Readonly<Record<string, string>>]>([
    ['include.path', { config: setting('include', 'path', `${NETWORK}/x`) }],
    [
      'includeIf.*.path',
      { config: setting('includeIf "gitdir:C:/work/"', 'path', `${NETWORK}/x`) },
    ],
    [
      'an include.path in an included file',
      {
        config: setting('include', 'path', 'more/one.inc'),
        'more/one.inc': setting('include', 'path', 'two.inc'),
        'more/two.inc': setting('include', 'path', `${NETWORK}/x`),
      },
    ],
    [
      'core.excludesFile in an included file',
      {
        config: setting('include', 'path', 'one.inc'),
        'one.inc': setting('core', 'excludesFile', `${NETWORK}/x`),
      },
    ],
    ['core.worktree', { config: setting('core', 'worktree', `${NETWORK}/x`) }],
    ['core.excludesFile', { config: setting('core', 'excludesFile', `${NETWORK}/x`) }],
    [
      'core.excludesFile with escaped backslashes',
      { config: setting('core', 'excludesFile', '"\\\\\\\\server.invalid\\\\share\\\\x"') },
    ],
    [
      'an optional core.excludesFile',
      { config: setting('core', 'excludesFile', `:(optional)${NETWORK}/x`) },
    ],
    [
      'core.excludesFile behind the install prefix',
      { config: setting('core', 'excludesFile', `%(prefix)/${NETWORK}/x`) },
    ],
    [
      'an optional core.hooksPath',
      { config: setting('core', 'hooksPath', `:(optional)${NETWORK}/x`) },
    ],
    ['core.attributesFile', { config: setting('core', 'attributesFile', `${NETWORK}/x`) }],
    ['mailmap.file', { config: setting('mailmap', 'file', `${NETWORK}/x`) }],
    [
      'extensions.refStorage',
      { config: setting('extensions', 'refStorage', `files://${NETWORK}/x`) },
    ],
    [
      'extensions.objectStorage',
      { config: setting('extensions', 'objectStorage', `files://${NETWORK}/x`) },
    ],
    [
      'the alternates of the folder extensions.objectStorage names',
      {
        config: setting('extensions', 'objectStorage', 'files://store'),
        'store/info/alternates': `${NETWORK}/x\n`,
      },
    ],
    [
      'the config of one worktree',
      {
        config: setting('extensions', 'worktreeConfig', 'true'),
        'config.worktree': setting('core', 'worktree', `${NETWORK}/x`),
      },
    ],
    ['objects/info/alternates', { 'objects/info/alternates': `# cache\n${NETWORK}/x\n` }],
    [
      'the alternates of an alternate',
      {
        'objects/info/alternates': '../cache/objects\n',
        'cache/objects/info/alternates': `${NETWORK}/x\n`,
      },
    ],
    [
      'a quoted line in objects/info/alternates',
      { 'objects/info/alternates': '"\\057/server.invalid/share/x"\n' },
    ],
    ['commondir', { commondir: `${NETWORK}\n` }],
  ])('%s naming a network path is refused', (place, files) => {
    repositoryWith(files);

    const reason = place.startsWith('a quoted line') ? 'unresolvable-path' : 'network-path';
    expect(refusalOf()).toMatchObject({ reason });
  });

  test('an include in the home folder is followed to the network path it names', () => {
    write(join(root, 'home', 'more.inc'), setting('include', 'path', `${NETWORK}/x`));
    repositoryWith({ config: setting('include', 'path', '~/more.inc') });

    expect(isRefused()).toBe(true);
  });

  test.each(['config', 'objects/info/alternates'])(
    'a linked worktree is refused for the shared %s of its repository',
    (name) => {
      const shared = gitDirectory(join(root, 'main', '.git'));
      const linked = gitDirectory(join(shared, 'worktrees', 'handbook'));
      write(join(linked, 'commondir'), '../..\n');
      write(join(folder, '.git'), `gitdir: ${linked}\n`);
      expect(isRefused()).toBe(false);

      const content = { config: setting('mailmap', 'file', `${NETWORK}/x`) }[name];
      write(join(shared, name), content ?? `${NETWORK}/x\n`);

      expect(isRefused()).toBe(true);
    },
  );

  test('a .git file is refused when Git would read less of it than its size', () => {
    gitDirectory(join(folder, 'state'));
    write(join(folder, '.git'), 'gitdir: state\0junk');

    expect(isRefused()).toBe(true);
    expect(gitFindsRepository(folder)).toBe(true);
  });

  const FILES = ['commondir', 'config', 'config.worktree', 'objects/info/alternates'];

  const WORKTREE_CONFIG = setting('extensions', 'worktreeConfig', 'true');

  test.each(FILES)('a NUL byte in %s is refused', (name) => {
    repositoryWith({ config: WORKTREE_CONFIG, [name]: '\0' });

    expect(refusalOf()).toEqual({ reason: 'malformed', file: name });
  });

  test.each(FILES)('a folder in place of %s is refused', (name) => {
    repositoryWith({ config: WORKTREE_CONFIG });
    rmSync(join(folder, '.git', name), { force: true });
    mkdirSync(join(folder, '.git', name), { recursive: true });

    expect(refusalOf()).toEqual({ reason: 'unreadable', file: name });
  });

  test.each(['config', 'objects/info/alternates'])('%s may be 1 MiB and no larger', (name) => {
    repositoryWith({ [name]: '#'.repeat(MEBIBYTE) });
    expect(isRefused()).toBe(false);

    repositoryWith({ [name]: '#'.repeat(MEBIBYTE + 1) });
    expect(refusalOf()).toEqual({ reason: 'too-large', file: name });
  });

  test('a .git file and a commondir over 1 MiB are refused', () => {
    repositoryWith({ commondir: `.${'\n'.repeat(MEBIBYTE)}` });
    expect(isRefused()).toBe(true);

    rmSync(join(folder, '.git'), { recursive: true });
    gitDirectory(join(folder, 'state'));
    write(join(folder, '.git'), `gitdir: state${'\n'.repeat(MEBIBYTE)}`);
    expect(isRefused()).toBe(true);
  });

  test('a config that Git stops reading part way is refused', () => {
    repositoryWith({ config: '[core\n' });

    const refusal = refusalOf();
    if (refusal === null) throw new Error('the config was accepted');
    expect(describeGitReadRefusal(refusal)).toBe('Git metadata is malformed (config)');
  });

  test('config files that include each other without end are refused', () => {
    repositoryWith({
      config: setting('include', 'path', 'loop.inc'),
      'loop.inc': setting('include', 'path', 'loop.inc').repeat(3),
    });

    expect(refusalOf()).toEqual({ reason: 'too-many-files', file: 'an included config file' });
  });

  test.each(['config', 'objects/info/alternates'])(
    'a %s of 1 MiB that names file after file is refused without following them all',
    (name) => {
      const line = name === 'config' ? '[include]path=a\n' : 'a\n';
      repositoryWith({ [name]: line.repeat(Math.floor(MEBIBYTE / line.length)) });

      fileSystem.watch.clear();

      expect(refusalOf()).toMatchObject({ reason: 'too-many-files' });
      expect(fileSystem.watch.paths.length).toBeLessThan(5_000);
    },
  );

  test.each<[string, string, Readonly<Record<string, string>>]>([
    ['commondir', 'commondir', { commondir: 'state.\n' }],
    ['commondir', 'commondir', { commondir: 'state /main\n' }],
    ['alternates', 'objects/info/alternates', { 'objects/info/alternates': 'cache.\n' }],
    ['include.path', 'config', { config: setting('include', 'path', '"more ."') }],
    ['include.path', 'config', { config: setting('include', 'path', '~/notes./more.inc') }],
  ])('on Windows a %s that Windows trims is refused in %s', (_place, file, files) => {
    repositoryWith(files);
    useWindowsRules();

    expect(refusalOf()).toEqual({ reason: 'unresolvable-path', file });
  });

  test('on Windows a .git file that Windows trims is refused, and dot segments are not', () => {
    const shared = gitDirectory(join(root, 'main', '.git'));
    const linked = gitDirectory(join(shared, 'worktrees', 'handbook'));
    write(join(linked, 'commondir'), '../.././\n');
    write(join(folder, '.git'), 'gitdir: ../main/./.git/worktrees/handbook\n');
    useWindowsRules();
    expect(inspect()).toMatchObject({
      refusal: null,
      repository: {
        top: folder,
        gitDir: linked,
        excludeFile: join(shared, 'info', 'exclude'),
      },
    });

    write(join(folder, '.git'), 'gitdir: ../main/.git./worktrees/handbook\n');

    expect(refusalOf()).toEqual({ reason: 'unresolvable-path', file: '.git' });
  });

  test.skipIf(process.platform === 'win32')(
    'a folder name that ends with a period is followed where the system keeps it',
    () => {
      const shared = gitDirectory(join(root, 'Acme Inc.', '.git'));
      write(join(folder, '.git'), `gitdir: ${shared}\n`);
      expect(isRefused()).toBe(false);

      write(join(shared, 'objects', 'info', 'alternates'), `${NETWORK}/x\n`);

      expect(refusalOf()).toMatchObject({ reason: 'network-path' });
    },
  );

  test.each(['%(prefix)/etc', '~someone'])(
    'an include from %s, which only Git can find, is refused and another setting there is not',
    (place) => {
      repositoryWith({ config: setting('core', 'attributesFile', `${place}/gitattributes`) });
      expect(isRefused()).toBe(false);

      repositoryWith({ config: setting('include', 'path', `${place}/more.inc`) });

      expect(refusalOf()).toEqual({ reason: 'unresolvable-path', file: 'config' });
    },
  );

  test.each(['C:state', 'st\uFFFDte'])('a .git file naming %j is refused', (target) => {
    write(join(folder, '.git'), `gitdir: ${target}\n`);

    expect(isRefused()).toBe(true);
  });

  test('Windows finds the home folder on its home drive before the user profile', () => {
    write(join(root, 'drive', 'more.inc'), setting('include', 'path', `${NETWORK}/x`));
    repositoryWith({ config: setting('include', 'path', '~/more.inc') });
    vi.stubEnv('HOME', undefined);
    vi.stubEnv('HOMEDRIVE', root);
    vi.stubEnv('HOMEPATH', '/drive');
    useWindowsRules();
    expect(refusalOf()).toMatchObject({ reason: 'network-path' });

    vi.stubEnv('HOMEPATH', '/gone');
    expect(isRefused()).toBe(false);

    write(join(root, 'home', 'more.inc'), setting('include', 'path', `${NETWORK}/x`));
    expect(refusalOf()).toMatchObject({ reason: 'network-path' });
  });

  test.each<[string, string, string]>([
    ['a home folder on a network path', `${NETWORK}/home`, 'network-path'],
    ['a home folder whose name cannot be decoded', '/st\uFFFDte', 'unresolvable-path'],
  ])('an include in %s is refused', (_place, home, reason) => {
    repositoryWith({ config: setting('include', 'path', '~/more.inc') });
    vi.stubEnv('HOME', home);

    expect(refusalOf()).toEqual({ reason, file: 'config' });
  });

  describe('the ceiling list', () => {
    let below = '';

    beforeEach(() => {
      write(join(root, '.git'), `gitdir: ${NETWORK}\n`);
      below = join(folder, 'notes');
      mkdirSync(below);
    });

    const reaches = (ceilings: string) => inspect({ ceilings }, below).refusal !== null;

    function gitReaches(...lists: readonly string[]): boolean[] {
      rmSync(join(root, '.git'));
      gitDirectory(join(root, '.git'));
      return lists.map((ceilings) => gitFindsRepository(below, ceilings));
    }

    test('ends the search below any folder it names', () => {
      expect(reaches(join(root, 'elsewhere'))).toBe(true);
      expect(reaches(root)).toBe(false);
      expect(reaches([join(root, 'elsewhere'), folder].join(delimiter))).toBe(false);
      expect(reaches(below)).toBe(true);
      expect(reaches('handbook')).toBe(true);
    });

    test('does not end the search at a folder whose name holds the separator, as in Git', () => {
      const split = join(root, `hand${delimiter}book`);
      below = join(split, 'notes');
      mkdirSync(below, { recursive: true });

      expect([split, root].map(reaches)).toEqual([true, false]);
      expect(gitReaches(split, root)).toEqual([true, false]);
    });

    test.skipIf(process.platform === 'win32')(
      'follows a link in it until an empty entry, as in Git',
      () => {
        const link = join(root, 'link');
        symlinkSync(folder, link);
        const lists = [link, ['', link].join(delimiter), ['', folder].join(delimiter)];

        expect(lists.map(reaches)).toEqual([false, true, false]);
        expect(gitReaches(...lists)).toEqual([false, true, false]);
      },
    );
  });

  test('the search stays on one file system unless Git is told to cross it or runs on Windows', () => {
    write(join(root, '.git'), `gitdir: ${NETWORK}\n`);
    fileSystem.mountedAt = folder;
    expect(isRefused({ acrossFilesystems: true })).toBe(true);
    if (process.platform !== 'win32') expect(isRefused()).toBe(false);

    useWindowsRules();
    expect(isRefused()).toBe(true);
  });

  test('the inherited search follows the environment', () => {
    expect(inheritedGitSearch({})).toEqual({ ceilings: undefined, acrossFilesystems: false });
    expect(
      ['1', 'true', 'yes', '0', 'false', ''].map(
        (value) => inheritedGitSearch({ GIT_DISCOVERY_ACROSS_FILESYSTEM: value }).acrossFilesystems,
      ),
    ).toEqual([true, true, true, false, false, false]);
    expect(inheritedGitSearch({ GIT_CEILING_DIRECTORIES: root }).ceilings).toBe(root);
  });

  test.each<[string, boolean]>([
    ['', false],
    [setting('extensions', 'worktreeConfig', 'false'), false],
    [setting('extensions', 'worktreeConfig', '0'), false],
    [`${WORKTREE_CONFIG}${setting('extensions', 'worktreeConfig', 'off')}`, false],
    [WORKTREE_CONFIG, true],
    ['[extensions]\n\tworktreeConfig\n', true],
    [setting('extensions', 'worktreeConfig', 'unknown'), true],
  ])('with the shared config %j, reading config.worktree is %s', (config, isRead) => {
    repositoryWith({ config, 'config.worktree': setting('core', 'worktree', `${NETWORK}/x`) });

    expect(refusalOf()?.file).toBe(isRead ? 'config.worktree' : undefined);
  });

  describe.skipIf(process.platform === 'win32')('symbolic links', () => {
    function link(path: string, target: string): void {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(dirname(path), { recursive: true });
      symlinkSync(target, path);
    }

    test.each<[string, string, () => void]>([
      ['.git', '.git', () => link(join(folder, '.git'), `${NETWORK}/repo/.git`)],
      [
        'the folder a .git file names',
        '.git',
        () => {
          link(join(folder, 'state'), NETWORK);
          rmSync(join(folder, '.git'), { recursive: true });
          write(join(folder, '.git'), 'gitdir: state/repo\n');
        },
      ],
      ['commondir', 'commondir', () => link(join(folder, '.git', 'commondir'), `${NETWORK}/x`)],
      ['objects', 'objects', () => link(join(folder, '.git', 'objects'), `${NETWORK}/x`)],
      ['refs', 'refs', () => link(join(folder, '.git', 'refs'), `${NETWORK}/x`)],
      ['config', 'config', () => link(join(folder, '.git', 'config'), `${NETWORK}/x`)],
      [
        'config behind a local link',
        'config',
        () => {
          link(join(root, 'shared'), `${NETWORK}/x`);
          link(join(folder, '.git', 'config'), '../../shared');
        },
      ],
      [
        'config.worktree',
        'config.worktree',
        () => {
          write(join(folder, '.git', 'config'), WORKTREE_CONFIG);
          link(join(folder, '.git', 'config.worktree'), `${NETWORK}/x`);
        },
      ],
      [
        'an included file',
        'an included config file',
        () => {
          write(join(folder, '.git', 'config'), setting('include', 'path', 'more.inc'));
          link(join(folder, '.git', 'more.inc'), `${NETWORK}/x`);
        },
      ],
      [
        'the file core.excludesFile names',
        'config',
        () => {
          write(join(folder, '.git', 'config'), setting('core', 'excludesFile', 'ignore'));
          link(join(folder, 'ignore'), `${NETWORK}/x`);
        },
      ],
      [
        'info/exclude',
        'info/exclude',
        () => link(join(folder, '.git', 'info', 'exclude'), `${NETWORK}/x`),
      ],
      [
        'the folder of info/exclude behind two local links',
        'info/exclude',
        () => {
          link(join(root, 'last'), NETWORK);
          link(join(root, 'middle'), 'last');
          link(join(folder, '.git', 'info'), '../../middle');
        },
      ],
      ...(['refStorage', 'objectStorage'] as const).map((key): [string, string, () => void] => [
        `the folder extensions.${key} names`,
        'config',
        () => {
          write(join(folder, '.git', 'config'), setting('extensions', key, 'files://store'));
          link(join(folder, '.git', 'store'), NETWORK);
        },
      ]),
      [
        'alternates',
        'objects/info/alternates',
        () => link(join(folder, '.git', 'objects', 'info', 'alternates'), `${NETWORK}/x`),
      ],
      [
        'a folder that a commondir leaves again',
        'commondir',
        () => {
          link(join(folder, '.git', 'a'), '\\\\server.invalid\\share');
          write(join(folder, '.git', 'commondir'), 'a/../b/c\n');
        },
      ],
      [
        'a folder that a link on the way to info/exclude leaves again',
        'info/exclude',
        () => {
          link(join(folder, '.git', 'a'), NETWORK);
          link(join(folder, '.git', 'info'), 'a/../b');
        },
      ],
      [
        'a folder on the way to an alternate',
        'objects/info/alternates',
        () => {
          link(join(folder, '.git', 'cache'), NETWORK);
          write(join(folder, '.git', 'objects', 'info', 'alternates'), '../cache/objects\n');
        },
      ],
    ])('%s leading to a network path is refused before it is opened', (_place, file, arrange) => {
      repositoryWith({});
      expect(isRefused()).toBe(false);
      arrange();

      const { refusal, consulted } = inspect();
      expect(refusal).toEqual({ reason: 'network-path', file });
      expect(haveGitPathsChanged(consulted)).toBe(false);
    });

    test('a link on the way to info/exclude is watched and nothing beneath it is', () => {
      repositoryWith({ 'info/exclude': '' });
      const info = join(folder, '.git', 'info');
      link(info, NETWORK);
      const { consulted } = inspect();
      const watched = consulted.map(({ path }) => path);
      expect(watched).toContain(info);
      expect(watched).not.toContain(join(info, 'exclude'));
      expect(haveGitPathsChanged(consulted)).toBe(false);

      link(info, root);

      expect(haveGitPathsChanged(consulted)).toBe(true);
    });

    test('a folder that becomes a link to a network path is noticed without following it', () => {
      repositoryWith({ 'info/exclude': '' });
      const { refusal, consulted } = inspect();
      expect(refusal).toBeNull();
      expect(consulted.map(({ path }) => path)).toContain(join(folder, '.git', 'info', 'exclude'));

      link(join(folder, '.git', 'info'), NETWORK);

      expect(haveGitPathsChanged(consulted)).toBe(true);
    });

    test('a changed link in the middle of a chain is noticed even when nothing else about it differs', () => {
      repositoryWith({});
      for (const name of ['one', 'two']) write(join(root, name, 'exclude'), '');
      const middle = join(root, 'middle');
      link(middle, 'one');
      link(join(folder, '.git', 'info'), '../../middle');
      const { consulted } = inspect();
      expect(haveGitPathsChanged(consulted)).toBe(false);

      fileSystem.keptEntries.set(middle, lstatSync(middle, { bigint: true }));
      link(middle, 'two');

      expect(haveGitPathsChanged(consulted)).toBe(true);
    });

    test('a commondir that leaves a linked folder again leads where Git goes', () => {
      const shared = gitDirectory(join(root, 'real', 'shared'));
      mkdirSync(join(root, 'real', 'deep'));
      repositoryWith({ commondir: 'a/../shared\n' });
      link(join(folder, '.git', 'a'), join(root, 'real', 'deep'));
      const { stdout } = spawnSync('git', ['-C', folder, 'rev-parse', '--git-common-dir'], {
        encoding: 'utf-8',
      });
      expect(realpathSync.native(stdout.trim())).toBe(shared);

      expect(inspect()).toMatchObject({
        refusal: null,
        repository: { excludeFile: join(shared, 'info', 'exclude') },
      });
    });

    test('a path that Windows and Git would follow to different places is refused there', () => {
      repositoryWith({ config: setting('include', 'path', 'a/../more.inc') });
      mkdirSync(join(root, 'real', 'deep'), { recursive: true });
      write(join(root, 'real', 'more.inc'), '');
      link(join(folder, '.git', 'a'), join(root, 'real', 'deep'));
      expect(refusalOf()).toBeNull();
      useWindowsRules();

      expect(refusalOf()).toMatchObject({ reason: 'unresolvable-path' });

      link(join(folder, '.git', 'more.inc'), NETWORK);

      expect(refusalOf()).toMatchObject({ reason: 'network-path' });
    });

    test('a folder opened through a link to a network path is still inspected', () => {
      repositoryWith({});
      const opened = join(root, 'opened');
      link(opened, `/${folder}`);

      expect(inspect({}, opened)).toMatchObject({ refusal: null, repository: { top: folder } });
    });

    test.each(['refs/heads/main', 'refs\\heads\\main'])(
      'a HEAD linked to %s makes a repository',
      (target) => {
        repositoryWith({ 'objects/info/alternates': `${NETWORK}/x\n` });
        link(join(folder, '.git', 'HEAD'), target);

        expect(refusalOf()).toMatchObject({ reason: 'network-path' });
      },
    );

    test('the alternates of a linked alternate are found from the folder it leads to', () => {
      const real = join(root, 'store', 'deep', 'objects');
      write(join(real, 'info', 'alternates'), '../next/objects\n');
      write(join(root, 'store', 'deep', 'next', 'objects', 'info', 'alternates'), '');
      repositoryWith({ 'objects/info/alternates': '../cache\n' });
      link(join(folder, '.git', 'cache'), real);
      expect(isRefused()).toBe(false);

      write(join(root, 'store', 'deep', 'next', 'objects', 'info', 'alternates'), `${NETWORK}/x\n`);

      expect(refusalOf()).toMatchObject({ reason: 'network-path' });
    });

    test('links between folders on this computer are followed', () => {
      const real = gitDirectory(join(root, 'real', '.git'));
      write(join(real, 'shared.inc'), setting('user', 'name', 'Ada'));
      write(join(real, 'config'), setting('include', 'path', 'link.inc'));
      link(join(real, 'link.inc'), 'shared.inc');
      link(join(folder, '.git'), real);

      expect(inspect()).toMatchObject({
        refusal: null,
        repository: { top: folder, gitDir: real, excludeFile: join(real, 'info', 'exclude') },
      });
    });

    test('a link that leads back to itself is refused where Git reads it', () => {
      repositoryWith({});
      link(join(folder, '.git', 'config'), 'config');

      expect(refusalOf()).toEqual({ reason: 'unreadable', file: 'config' });
    });
  });

  describe('the ignore file a refused repository names', () => {
    const REFUSED = { 'objects/info/alternates': `${NETWORK}/x\n` };
    const ignoreFile = (path: string) => setting('core', 'excludesFile', path);
    const named = () => {
      const { refusal, ignoreFile } = inspect();
      expect(refusal).not.toBeNull();
      return ignoreFile;
    };

    test('is the last one on this computer', () => {
      const config = [ignoreFile('first'), setting('include', 'path', 'more.inc')].join('\n');
      repositoryWith({ ...REFUSED, config, 'more.inc': ignoreFile('second') });
      expect(named()).toBe(join(folder, 'second'));

      repositoryWith({ ...REFUSED, config, 'more.inc': ignoreFile('~/ignore') });
      expect(named()).toBe(join(root, 'home', 'ignore'));

      repositoryWith({ ...REFUSED, config, 'more.inc': ignoreFile(`${NETWORK}/ignore`) });
      expect(named()).toBe(join(folder, 'first'));
    });

    test('is found in a config that also includes a network path', () => {
      repositoryWith({
        config: [setting('include', 'path', `${NETWORK}/x`), ignoreFile('local')].join('\n'),
      });

      expect(named()).toBe(join(folder, 'local'));
    });

    test('is never one behind a condition', () => {
      const conditional = setting('includeIf "onbranch:main"', 'path', 'branch.inc');
      repositoryWith({ ...REFUSED, config: conditional, 'branch.inc': ignoreFile('branch') });
      expect(named()).toBeNull();

      repositoryWith({ ...REFUSED, config: `${ignoreFile('all')}${conditional}` });
      expect(named()).toBe(join(folder, 'all'));
    });

    test.each(['', '%(prefix)/ignore', '~someone/ignore', '~someone'])(
      'is not looked for when it is spelled %j',
      (spelled) => {
        repositoryWith({ ...REFUSED, config: ignoreFile(spelled) });

        expect(named()).toBeNull();
      },
    );

    describe('beside a core.worktree', () => {
      const FORMAT = setting('core', 'repositoryFormatVersion', '0');
      const askGit = (from: string, ...args: string[]) =>
        spawnSync('git', ['-C', from, ...args], { encoding: 'utf-8' }).stdout.trim();

      test('is found there, and its rules start there, as in Git', () => {
        const work = join(folder, 'work');
        const below = join(work, 'notes');
        write(join(below, 'private.md'), '');
        write(join(work, 'ignore'), '/notes/private.md\n');
        const worktree = setting('core', 'worktree', '../work');
        repositoryWith({ config: `${FORMAT}${ignoreFile('ignore')}${worktree}` });
        expect(askGit(below, 'rev-parse', '--show-prefix')).toBe('notes/');
        expect(askGit(below, 'check-ignore', '-v', 'private.md')).toMatch(/^ignore:1:/);

        expect(inspect({}, below)).toMatchObject({
          refusal: null,
          repository: { top: work },
          ignoreFile: join(work, 'ignore'),
        });
      });

      test('starts at a folder outside it, as in Git', () => {
        mkdirSync(join(folder, 'work'));
        const beside = join(folder, 'beside');
        mkdirSync(beside);
        repositoryWith({ config: `${FORMAT}${setting('core', 'worktree', '../work')}` });
        expect(askGit(beside, 'rev-parse', '--show-prefix')).toBe('');

        expect(inspect({}, beside)).toMatchObject({ refusal: null, repository: { top: beside } });
      });

      test.skipIf(platform === 'win32').each(['beside', 'work'])(
        'is refused when the one in %s leads to a network path and the folder is outside it',
        (place) => {
          for (const name of ['beside', 'work']) mkdirSync(join(folder, name));
          repositoryWith({
            config: `${FORMAT}${ignoreFile('ignore')}${setting('core', 'worktree', '../work')}`,
          });
          const beside = join(folder, 'beside');
          expect(inspect({}, beside)).toMatchObject({
            refusal: null,
            ignoreFile: join(beside, 'ignore'),
          });

          symlinkSync(NETWORK, join(folder, place, 'ignore'));

          expect(inspect({}, beside).refusal).toEqual({ reason: 'network-path', file: 'config' });
        },
      );

      test.each<[string, () => void]>([
        [
          'an included file',
          () => {
            const include = setting('include', 'path', 'more.inc');
            repositoryWith({
              config: `${FORMAT}${ignoreFile('ignore')}${include}`,
              'more.inc': setting('core', 'worktree', '../work'),
            });
          },
        ],
        [
          'the shared config of a linked worktree',
          () => {
            const shared = gitDirectory(join(root, 'main', '.git'));
            const linked = gitDirectory(join(shared, 'worktrees', 'handbook'));
            write(join(linked, 'commondir'), '../..\n');
            write(join(linked, 'gitdir'), `${join(folder, '.git')}\n`);
            write(join(folder, '.git'), `gitdir: ${linked}\n`);
            const worktree = setting('core', 'worktree', join(folder, 'work'));
            write(join(shared, 'config'), `${FORMAT}${ignoreFile('ignore')}${worktree}`);
          },
        ],
      ])('stays in the folder when %s sets it, as in Git', (_place, arrange) => {
        mkdirSync(join(folder, 'work'));
        arrange();
        const top = askGit(folder, 'rev-parse', '--show-toplevel');
        expect(realpathSync.native(top)).toBe(folder);

        expect(inspect()).toMatchObject({
          refusal: null,
          repository: { top: folder },
          ignoreFile: join(folder, 'ignore'),
        });
      });
    });
  });

  test('rules are still found while HEAD cannot be opened, and its return is noticed', (ctx) => {
    ctx.skip(runningAsRoot || process.platform === 'win32', 'chmod does not stop this reader');
    repositoryWith({ 'info/exclude': 'private.md\n' });
    const head = join(folder, '.git', 'HEAD');
    chmodSync(head, 0o000);
    onTestFinished(() => {
      if (existsSync(head)) chmodSync(head, 0o644);
    });

    const { refusal, repository, consulted } = inspect();

    expect(refusal).toEqual({ reason: 'unreadable', file: 'HEAD', code: 'EACCES' });
    expect(repository?.excludeFile).toBe(join(folder, '.git', 'info', 'exclude'));
    expect(consulted.find(({ path }) => path === head)).toMatchObject({
      openFailure: 'unreadable:EACCES',
    });
    expect(haveGitPathsChanged(consulted)).toBe(false);

    chmodSync(head, 0o644);

    expect(haveGitPathsChanged(consulted)).toBe(true);
    expect(isRefused()).toBe(false);
  });

  test('a file that opens again without any other change is noticed', () => {
    repositoryWith({});
    const { consulted } = inspect();
    const head = consulted.find(({ path }) => path === join(folder, '.git', 'HEAD'));
    if (head === undefined) throw new Error('HEAD was not consulted');
    expect(haveGitPathsChanged([head])).toBe(false);

    expect(haveGitPathsChanged([{ ...head, openFailure: 'unreadable:EBUSY' }])).toBe(true);
  });

  test('a pointer with a mebibyte of line ends before its last character is read at once', () => {
    const lineEnds = '\r\n'.repeat(MEBIBYTE / 2 - 16);
    write(join(folder, '.git'), `gitdir: state${lineEnds}x`);

    expect(inspect().repository?.gitDir ?? null).toBeNull();
  });

  test('a network path behind an empty .git folder is refused', () => {
    mkdirSync(join(folder, '.git'));
    write(join(root, '.git'), `gitdir: ${NETWORK}\n`);

    expect(isRefused()).toBe(true);
  });

  test('a repository that only mentions network paths Git does not open is allowed', () => {
    repositoryWith({
      config: [
        `# path = ${NETWORK}/x`,
        setting('remote "origin"', 'url', `${NETWORK}/repo.git`),
        setting('core', 'hooksPath', `${NETWORK}/hooks`),
        setting('core', 'excludesFile', '~/ignore'),
        setting('include', 'path', 'local.inc'),
        setting('include', 'path', 'missing.inc'),
        setting('extensions', 'refStorage', 'files'),
      ].join('\n'),
      'local.inc': setting('user', 'name', NETWORK),
      'objects/info/alternates': `# ${NETWORK}/x\n\n../cache/objects\n`,
    });

    expect(isRefused()).toBe(false);
  });

  test('a repository nested in a folder whose .git file names a network path is allowed', () => {
    write(join(root, '.git'), `gitdir: ${NETWORK}\n`);
    expect(isRefused()).toBe(true);

    repositoryWith({});

    expect(isRefused()).toBe(false);
  });

  test('a commondir file in an ordinary folder is not read as a pointer', () => {
    write(join(folder, 'commondir'), `${NETWORK}\n`);
    write(join(root, 'commondir'), `${NETWORK}\n`);
    expect(isRefused()).toBe(false);

    write(join(root, 'HEAD'), 'ref: refs/heads/main\n');
    expect(isRefused()).toBe(true);
  });

  test.each<[string, () => void]>([
    ['no repository', () => {}],
    ['a folder named HEAD', () => mkdirSync(join(folder, 'HEAD'))],
    ['a binary file named HEAD', () => write(join(folder, 'HEAD'), '\0'.repeat(MEBIBYTE + 1))],
    [
      'a .git file for a repository that is gone',
      () => write(join(folder, '.git'), 'gitdir: gone'),
    ],
    ['a .git file Git rejects', () => write(join(folder, '.git'), 'not a pointer\n')],
  ])('a folder with %s is allowed', (_case, arrange) => {
    arrange();

    expect(isRefused()).toBe(false);
  });
});
