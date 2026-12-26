import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { runningAsRoot } from '../../../test-support/capabilities.test-helper.ts';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  createContentFilter,
  createContentFilterAsync,
  IgnorePolicyUnavailableError,
  locateIgnoreRuleFiles,
} from './content-filter.ts';
import { gitExecutable } from './git-preflight.ts';
import { getLogger } from './logger.ts';

const watch = await vi.hoisted(async () => {
  const { NetworkShareWatch } = await import(
    '../../../test-support/network-share-watch.test-helper.ts'
  );
  return new NetworkShareWatch();
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, ...watch.files(actual) };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const links = await vi.importActual<typeof import('node:fs')>('node:fs');
  return { ...actual, ...watch.asyncFiles(actual, links) };
});

interface GitEnd {
  readonly asked: string;
  readonly status: number | null;
  readonly code: string;
}

const gitChild = vi.hoisted((): { end: GitEnd | null } => ({ end: null }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: ((command: string, args: readonly string[], options: object) => {
      const result = actual.spawnSync(command, args, options);
      const { end } = gitChild;
      if (end === null || !args.includes(end.asked)) return result;
      return {
        ...result,
        status: end.status,
        error: Object.assign(new Error(), { code: end.code }),
      };
    }) as typeof actual.spawnSync,
  };
});

vi.setConfig({ testTimeout: 90_000 });

const NETWORK_FOLDERS = ['//server.invalid/share/repo', '\\\\server.invalid\\share\\repo'];
const CANDIDATES = ['doc.md', 'draft.md', 'global.md', 'private.md', 'secret.md'];

let root = '';
let folder = '';
let gitTrace = '';

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-filter-network-')));
  folder = join(root, 'handbook');
  gitTrace = join(root, 'git-trace');
  mkdirSync(folder);
  mkdirSync(join(root, 'xdg', 'git'), { recursive: true });
  writeFileSync(join(root, 'xdg', 'git', 'ignore'), 'global.md\n');
  writeFileSync(join(root, 'global-gitconfig'), '');
  writeFileSync(join(folder, '.gitignore'), 'draft.md\n');
  for (const name of Object.keys(process.env)) {
    if (/^GIT_/i.test(name)) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'global-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
  watch.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  gitChild.end = null;
  rmSync(root, { recursive: true, force: true });
  expect(watch.reachedShare).toEqual([]);
});

function git(...args: string[]): void {
  execFileSync(gitExecutable(), args, { cwd: folder, stdio: 'ignore' });
}

function initRepository(path = folder, excluded = 'secret.md'): void {
  execFileSync(gitExecutable(), ['init', '-q', path], { stdio: 'ignore' });
  configureTestGitRepository(path);
  writeFileSync(join(path, '.git', 'info', 'exclude'), `${excluded}\n`);
}

function nameUserIgnoreFile(path: string): void {
  writeFileSync(join(root, 'global-gitconfig'), chooseIgnoreFile(path));
}

function includeWhen(condition: string, file: string): string {
  return `[includeIf ${JSON.stringify(condition)}]\n\tpath = ${JSON.stringify(file)}\n`;
}

function chooseIgnoreFile(path: string): string {
  return `[core]\n\texcludesFile = ${JSON.stringify(path)}\n`;
}

const ALTERNATES = ['.git', 'objects', 'info', 'alternates'] as const;

function nameNetworkAlternate(): void {
  writeFileSync(join(folder, ...ALTERNATES), '//server.invalid/share/objects\n');
}

function liveExcluded(create = createContentFilter): () => string[] {
  const filter = create({
    projectDir: folder,
    contentDir: folder,
    includeAssets: false,
    liveIgnoreFiles: true,
  });
  return () => CANDIDATES.filter((path) => filter.isExcluded(path));
}

function gitStartedInFolder(): boolean {
  if (!existsSync(gitTrace)) return false;
  return readFileSync(gitTrace, 'utf-8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .some(({ event, argv }) => event === 'start' && argv?.includes(folder));
}

function gitFolder(path: string, commonDir: string): void {
  for (const name of ['objects', 'refs']) mkdirSync(join(path, name), { recursive: true });
  writeFileSync(join(path, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(path, 'commondir'), `${commonDir}\n`);
}

async function openEveryWay() {
  const options = { projectDir: folder, contentDir: folder, includeAssets: false };
  watch.clear();
  vi.stubEnv('GIT_TRACE2_EVENT', gitTrace);
  const [ruleFiles, loadedAsync] = await Promise.all([
    locateIgnoreRuleFiles(folder),
    createContentFilterAsync(options),
  ]);
  const excluded = [
    createContentFilter(options),
    loadedAsync,
    createContentFilter({ ...options, liveIgnoreFiles: true }),
  ].map((filter) => CANDIDATES.filter((path) => filter.isExcluded(path)));
  vi.stubEnv('GIT_TRACE2_EVENT', undefined);
  return {
    ruleFiles,
    excluded,
    gitStartedInFolder: gitStartedInFolder(),
  };
}

function everyWay(...paths: string[]): string[][] {
  return [paths, paths, paths];
}

test('an ordinary repository is read through git', async () => {
  initRepository();

  expect(await openEveryWay()).toEqual({
    ruleFiles: [join(folder, '.gitignore'), join(folder, '.git', 'info', 'exclude')],
    excluded: everyWay('draft.md', 'global.md', 'secret.md'),
    gitStartedInFolder: true,
  });
  expect(watch.paths).toContain(join(folder, '.git', 'info', 'exclude'));
});

const POINTERS: readonly (readonly [string, (network: string) => void])[] = [
  ['a .git file', (network) => writeFileSync(join(folder, '.git'), `gitdir: ${network}/.git\n`)],
  [
    'a .git file followed by a second line',
    (network) => writeFileSync(join(folder, '.git'), `gitdir: ${network}/.git\nsecond\n`),
  ],
  ['a commondir inside the .git folder', (network) => gitFolder(join(folder, '.git'), network)],
  [
    'a commondir behind a .git file',
    (network) => {
      gitFolder(join(folder, 'state'), network);
      writeFileSync(join(folder, '.git'), 'gitdir: state\n');
    },
  ],
  [
    'a commondir in a folder laid out as a bare repository',
    (network) => gitFolder(folder, network),
  ],
  [
    'the .git file of an enclosing folder',
    (network) => writeFileSync(join(root, '.git'), `gitdir: ${network}/.git\n`),
  ],
  [
    'the .git file enclosing a folder with an empty .git folder',
    (network) => {
      mkdirSync(join(folder, '.git'));
      writeFileSync(join(root, '.git'), `gitdir: ${network}/.git\n`);
    },
  ],
];

test.each(
  POINTERS.flatMap(([place, arrange]) =>
    NETWORK_FOLDERS.map((network) => [place, network, arrange] as const),
  ),
)(
  '%s naming %s starts no git in the folder and costs only the rules behind it',
  async (_place, network, arrange) => {
    arrange(network);

    const opened = await openEveryWay();

    expect(opened.gitStartedInFolder).toBe(false);
    expect(opened.ruleFiles).toContain(join(folder, '.gitignore'));
    expect(opened.excluded).toEqual(everyWay('draft.md', 'global.md'));
  },
);

test('a worktree on a network path keeps the .gitignore above the folder and the ignore file of the user', async () => {
  writeFileSync(join(root, '.git'), 'gitdir: //server.invalid/share/repo/.git\n');
  writeFileSync(join(root, '.gitignore'), 'secret.md\n');
  writeFileSync(join(root, 'user-ignore'), 'doc.md\n');
  nameUserIgnoreFile(join(root, 'user-ignore'));

  const opened = await openEveryWay();

  expect(opened.ruleFiles).toEqual([join(folder, '.gitignore'), join(root, '.gitignore')]);
  const [once, onceAsync, live] = opened.excluded;
  expect([once, onceAsync]).toEqual([
    ['doc.md', 'draft.md'],
    ['doc.md', 'draft.md'],
  ]);
  expect(live).toEqual(['doc.md', 'draft.md', 'secret.md']);
});

test('a running filter drops the rules of a repository once the folder is linked to a network path', () => {
  const main = join(root, 'main');
  initRepository(main);
  writeFileSync(join(folder, '.git'), `gitdir: ${join(main, '.git')}\n`);
  const excluded = liveExcluded();
  expect(excluded()).toEqual(['draft.md', 'global.md', 'secret.md']);

  writeFileSync(join(folder, '.git'), 'gitdir: //server.invalid/share/repo/.git\n');

  expect(excluded()).toEqual(['draft.md', 'global.md']);
});

test.each([
  ...NETWORK_FOLDERS.map((network) => `${network}/ignore`),
  '\\\\?\\UNC\\server.invalid\\share\\ignore',
])('core.excludesfile naming %s is never opened and other rules still apply', async (named) => {
  initRepository();
  git('config', '--local', 'core.excludesfile', named);

  const opened = await openEveryWay();

  expect(opened.gitStartedInFolder).toBe(false);
  expect(opened.excluded).toEqual(everyWay('draft.md', 'global.md', 'secret.md'));

  writeFileSync(join(root, 'user-ignore'), 'doc.md\n');
  nameUserIgnoreFile(join(root, 'user-ignore'));

  expect((await openEveryWay()).excluded).toEqual(everyWay('doc.md', 'draft.md', 'secret.md'));
});

const LINKED_IGNORE = '\\\\server.invalid\\share\\ignore';

test.skipIf(process.platform === 'win32')(
  'an ignore file beside a folder outside core.worktree is not followed to a network path',
  async () => {
    initRepository();
    mkdirSync(join(root, 'elsewhere'));
    git('config', 'core.excludesFile', 'ignore');
    git('config', 'core.worktree', join(root, 'elsewhere'));
    writeFileSync(join(folder, 'ignore'), 'doc.md\n');
    expect((await openEveryWay()).excluded).toEqual(everyWay('doc.md', 'draft.md', 'secret.md'));
    rmSync(gitTrace);

    rmSync(join(folder, 'ignore'));
    symlinkSync(LINKED_IGNORE, join(folder, 'ignore'));

    expect(await openEveryWay()).toMatchObject({
      excluded: everyWay('draft.md', 'global.md', 'secret.md'),
      gitStartedInFolder: false,
    });
  },
);

describe.skipIf(process.platform === 'win32')('a .gitignore that is a link', () => {
  const options = () => ({ projectDir: folder, contentDir: folder, includeAssets: false });

  test.each([
    ['the folder', () => folder, 'doc.md'],
    ['a folder below it', () => join(folder, 'notes'), 'notes/doc.md'],
  ])('in %s is refused before it leads to a network path', async (_place, at, asked) => {
    mkdirSync(join(folder, 'notes'));
    const ignoreFile = join(at(), '.gitignore');
    rmSync(ignoreFile, { force: true });
    writeFileSync(join(root, 'local-ignore'), 'doc.md\n');
    symlinkSync(join(root, 'local-ignore'), ignoreFile);
    expect(createContentFilter(options()).isExcluded(asked)).toBe(true);
    expect((await createContentFilterAsync(options())).isExcluded(asked)).toBe(true);
    const live = createContentFilter({ ...options(), liveIgnoreFiles: true });
    expect(live.isExcluded(asked)).toBe(true);

    rmSync(join(root, 'local-ignore'));
    symlinkSync(LINKED_IGNORE, join(root, 'local-ignore'));

    expect(() => createContentFilter(options())).toThrow(IgnorePolicyUnavailableError);
    await expect(createContentFilterAsync(options())).rejects.toThrow(IgnorePolicyUnavailableError);
    expect(() => live.isExcluded(asked)).toThrow(IgnorePolicyUnavailableError);
  });

  test('costs only its own rules where unreadable ignore files are skipped', () => {
    initRepository();
    rmSync(join(folder, '.gitignore'));
    symlinkSync(LINKED_IGNORE, join(folder, '.gitignore'));
    const filter = createContentFilter({
      ...options(),
      liveIgnoreFiles: true,
      skipUnreadableIgnoreFiles: true,
    });

    expect(CANDIDATES.filter((path) => filter.isExcluded(path))).toEqual([
      'global.md',
      'secret.md',
    ]);
  });

  test('applies in a folder that was itself opened through a link to a network path', () => {
    const opened = join(root, 'opened');
    symlinkSync(`/${folder}`, opened);
    rmSync(join(folder, '.gitignore'));
    writeFileSync(join(folder, 'shared-ignore'), 'doc.md\n');
    symlinkSync('shared-ignore', join(folder, '.gitignore'));

    const filter = createContentFilter({ ...options(), projectDir: opened, contentDir: opened });

    expect(filter.isExcluded('doc.md')).toBe(true);
  });
});

const UNRELATED: readonly (readonly [string, () => void])[] = [
  [
    'its alternates name',
    () =>
      writeFileSync(join(folder, '.git', 'objects', 'info', 'alternates'), '//server.invalid/x\n'),
  ],
  ['mailmap.file names', () => git('config', 'mailmap.file', '//server.invalid/share/mailmap')],
  ['include.path names', () => git('config', 'include.path', '//server.invalid/share/more')],
];

test.each(UNRELATED)(
  'the local ignore file of a repository still applies when %s a network path',
  async (_place, arrange) => {
    initRepository();
    writeFileSync(join(root, 'local-ignore'), 'doc.md\n');
    git('config', 'core.excludesFile', join(root, 'local-ignore'));
    const ordinary = await openEveryWay();
    expect(ordinary.excluded).toEqual(everyWay('doc.md', 'draft.md', 'secret.md'));
    rmSync(gitTrace);

    arrange();

    expect(await openEveryWay()).toEqual({
      ...ordinary,
      gitStartedInFolder: false,
    });
  },
);

test.each(UNRELATED)(
  'an ignore file the user chose for a folder still applies when %s a network path',
  async (_place, arrange) => {
    initRepository();
    writeFileSync(join(root, 'work-ignore'), 'doc.md\n');
    const work = join(root, 'work-gitconfig');
    writeFileSync(work, `[core]\n\texcludesFile = ${JSON.stringify(join(root, 'work-ignore'))}\n`);
    const condition = `gitdir:${folder.replaceAll('\\', '/')}/`;
    writeFileSync(join(root, 'global-gitconfig'), includeWhen(condition, work));
    arrange();

    expect(await openEveryWay()).toMatchObject({
      excluded: everyWay('doc.md', 'draft.md', 'secret.md'),
      gitStartedInFolder: false,
    });
  },
);

function addBranchIgnoreFile(rules: string): void {
  writeFileSync(join(root, 'branch-ignore'), rules);
  writeFileSync(join(root, 'branch-gitconfig'), chooseIgnoreFile(join(root, 'branch-ignore')));
  appendFileSync(
    join(folder, '.git', 'config'),
    includeWhen('onbranch:**', join(root, 'branch-gitconfig')),
  );
}

test('a running filter asks Git again once the network path is gone from the alternates', () => {
  initRepository();
  nameNetworkAlternate();
  addBranchIgnoreFile('doc.md\n');
  vi.stubEnv('GIT_TRACE2_EVENT', gitTrace);
  const excluded = liveExcluded();
  expect(excluded()).toEqual(['draft.md', 'global.md', 'secret.md']);
  expect(gitStartedInFolder()).toBe(false);

  rmSync(join(folder, ...ALTERNATES));

  expect(excluded()).toEqual(['doc.md', 'draft.md', 'secret.md']);
  expect(gitStartedInFolder()).toBe(true);
});

test('an ignore file only a condition in the repository chooses never brings back what the user hides', async () => {
  initRepository();
  nameNetworkAlternate();
  writeFileSync(join(root, 'user-ignore'), 'private.md\n');
  nameUserIgnoreFile(join(root, 'user-ignore'));
  addBranchIgnoreFile('!private.md\n');

  expect((await openEveryWay()).excluded).toEqual(everyWay('draft.md', 'private.md', 'secret.md'));
});

test.each(['%(prefix)', '~someone'])(
  'the ignore file of the user still applies when the repository names one in %s that only Git can find',
  async (place) => {
    initRepository();
    nameNetworkAlternate();
    mkdirSync(join(folder, place));
    writeFileSync(join(folder, place, 'ignore'), 'doc.md\n');
    git('config', 'core.excludesFile', `${place}/ignore`);

    expect((await openEveryWay()).excluded).toEqual(everyWay('draft.md', 'global.md', 'secret.md'));
  },
);

test('a running filter keeps the rules beside a HEAD it cannot open and asks Git once it can', (ctx) => {
  ctx.skip(runningAsRoot || process.platform === 'win32', 'chmod does not stop this reader');
  initRepository();
  addBranchIgnoreFile('doc.md\n');
  const head = join(folder, '.git', 'HEAD');
  chmodSync(head, 0o000);
  onTestFinished(() => {
    if (existsSync(head)) chmodSync(head, 0o644);
  });
  vi.stubEnv('GIT_TRACE2_EVENT', gitTrace);
  const excluded = liveExcluded();
  expect(excluded()).toEqual(['draft.md', 'global.md', 'secret.md']);
  expect(gitStartedInFolder()).toBe(false);

  chmodSync(head, 0o644);

  expect(excluded()).toEqual(['doc.md', 'draft.md', 'secret.md']);
  expect(gitStartedInFolder()).toBe(true);
});

test.skipIf(process.platform === 'win32')(
  'a running filter never follows .git/info to a network path and reads it again once it is local',
  () => {
    initRepository();
    const info = join(folder, '.git', 'info');
    const excluded = liveExcluded();
    expect(excluded()).toEqual(['draft.md', 'global.md', 'secret.md']);

    rmSync(info, { recursive: true });
    symlinkSync('//server.invalid/share/info', join(root, 'share'));
    symlinkSync(join(root, 'share'), info);
    expect(excluded()).toEqual(['draft.md', 'global.md']);
    expect(excluded()).toEqual(['draft.md', 'global.md']);
    expect(watch.reachedShare).toEqual([]);

    rmSync(info);
    mkdirSync(info);
    writeFileSync(join(info, 'exclude'), 'doc.md\n');

    expect(excluded()).toEqual(['doc.md', 'draft.md', 'global.md']);
  },
);

describe.skipIf(process.platform === 'win32')('while Git is interrupted', () => {
  let interrupted = '';
  let runs = '';

  const runCount = () => (existsSync(runs) ? readFileSync(runs, 'utf-8').length : 0);

  const spyOnOutcomes = () => {
    const warn = vi.spyOn(getLogger('content-filter'), 'warn');
    return () =>
      warn.mock.calls.map(([fields]) => {
        if (typeof fields !== 'object' || fields === null || !('outcome' in fields))
          throw new Error('Expected the Git probe outcome in the warning');
        return fields.outcome;
      });
  };

  beforeEach(() => {
    initRepository();
    const bin = join(root, 'bin');
    interrupted = join(root, 'interrupted');
    runs = join(root, 'runs');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nprintf x >> '${runs}'\nif [ -e '${interrupted}' ]; then kill -KILL $$; fi\nexec '${gitExecutable()}' "$@"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
    vi.useFakeTimers({ toFake: ['performance'] });
    writeFileSync(join(root, 'local-ignore'), 'doc.md\n');
  });

  test('a running filter keeps the ignore file it knew and asks again after a pause', () => {
    writeFileSync(join(root, 'user-ignore'), 'private.md\n');
    nameUserIgnoreFile(join(root, 'user-ignore'));
    const outcomes = spyOnOutcomes();
    const excluded = liveExcluded();
    expect(excluded()).toEqual(['draft.md', 'private.md', 'secret.md']);
    expect(outcomes()).toEqual([]);

    writeFileSync(interrupted, '');
    appendFileSync(join(folder, '.git', 'config'), chooseIgnoreFile(join(root, 'local-ignore')));
    expect(excluded()).toEqual(['draft.md', 'private.md', 'secret.md']);
    rmSync(interrupted);
    expect(excluded()).toEqual(['draft.md', 'private.md', 'secret.md']);
    expect(outcomes()).toEqual(['last-known-rules']);

    vi.advanceTimersByTime(30_000);

    expect(excluded()).toEqual(['doc.md', 'draft.md', 'secret.md']);
  });

  test('the ignore file the repository names applies from the first lookup', async () => {
    writeFileSync(interrupted, '');
    const outcomes = spyOnOutcomes();
    expect((await openEveryWay()).excluded).toEqual(everyWay('draft.md', 'global.md', 'secret.md'));
    expect(new Set(outcomes())).toEqual(new Set(['default-rules']));

    appendFileSync(join(folder, '.git', 'config'), chooseIgnoreFile(join(root, 'local-ignore')));
    vi.mocked(getLogger('content-filter').warn).mockClear();

    expect((await openEveryWay()).excluded).toEqual(everyWay('doc.md', 'draft.md', 'secret.md'));
    expect(new Set(outcomes())).toEqual(new Set(['repository-fallback']));
  });

  test('a running filter that never had an answer follows a changed choice of the repository', () => {
    writeFileSync(interrupted, '');
    const excluded = liveExcluded();
    expect(excluded()).toEqual(['draft.md', 'global.md', 'secret.md']);

    appendFileSync(join(folder, '.git', 'config'), chooseIgnoreFile(join(root, 'local-ignore')));

    expect(excluded()).toEqual(['doc.md', 'draft.md', 'secret.md']);
  });

  test('a running filter waits longer after each interruption until the settings change', () => {
    writeFileSync(interrupted, '');
    const excluded = liveExcluded();
    const asksAgainAfter = (pause: number) => {
      const before = runCount();
      vi.advanceTimersByTime(pause - 1);
      excluded();
      expect(runCount()).toBe(before);
      vi.advanceTimersByTime(1);
      excluded();
      expect(runCount()).toBeGreaterThan(before);
    };
    for (const pause of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) asksAgainAfter(pause);

    const before = runCount();
    appendFileSync(join(folder, '.git', 'config'), '[user]\n\tname = Ada\n');
    excluded();

    expect(runCount()).toBeGreaterThan(before);
    asksAgainAfter(30_000);
    asksAgainAfter(60_000);
  });
});

test.each<[string, GitEnd]>([
  [
    'ends with a status after its time ran out',
    { asked: 'core.excludesfile', status: 1, code: 'ETIMEDOUT' },
  ],
  ['cannot be started', { asked: 'core.excludesfile', status: null, code: 'ENOENT' }],
])('the ignore file the repository names applies when Git %s', (_end, end) => {
  initRepository();
  writeFileSync(join(root, 'local-ignore'), 'doc.md\n');
  git('config', 'core.excludesFile', join(root, 'local-ignore'));
  gitChild.end = end;

  expect(liveExcluded()()).toEqual(['doc.md', 'draft.md', 'secret.md']);
});

test('a running filter does not guess the ignore file of the user while Git cannot be told the folder', async () => {
  initRepository();
  nameNetworkAlternate();
  writeFileSync(join(root, 'work-ignore'), 'doc.md\n');
  writeFileSync(join(root, 'work-gitconfig'), chooseIgnoreFile(join(root, 'work-ignore')));
  writeFileSync(join(root, 'home-ignore'), 'private.md\n');
  writeFileSync(
    join(root, 'global-gitconfig'),
    `${chooseIgnoreFile(join(root, 'home-ignore'))}${includeWhen(
      `gitdir:${folder.replaceAll('\\', '/')}/`,
      join(root, 'work-gitconfig'),
    )}`,
  );
  vi.resetModules();
  const fresh = await import('./content-filter.ts');
  vi.useFakeTimers({ toFake: ['performance'] });
  const temporary = ['TMPDIR', 'TEMP', 'TMP'].map((name) => [name, process.env[name]] as const);
  for (const [name] of temporary) vi.stubEnv(name, join(root, 'gone'));
  const excluded = liveExcluded(fresh.createContentFilter);
  expect(excluded()).toEqual(['draft.md', 'global.md', 'secret.md']);

  for (const [name, value] of temporary) vi.stubEnv(name, value);
  vi.advanceTimersByTime(30_000);

  expect(excluded()).toEqual(['doc.md', 'draft.md', 'secret.md']);
});

test('a running filter follows the ignore file named by an included or per-worktree config', () => {
  initRepository();
  for (const name of ['doc', 'draft']) writeFileSync(join(root, `${name}-ignore`), `${name}.md\n`);
  writeFileSync(join(folder, '.gitignore'), '');
  const included = join(folder, '.git', 'more.inc');
  const choose = (path: string, name: string) =>
    writeFileSync(
      path,
      `[core]\n\texcludesFile = ${JSON.stringify(join(root, `${name}-ignore`))}\n`,
    );
  git('config', 'include.path', 'more.inc');
  git('config', 'extensions.worktreeConfig', 'true');
  const excluded = liveExcluded();
  expect(excluded()).toEqual(['global.md', 'secret.md']);

  choose(included, 'doc');
  expect(excluded()).toEqual(['doc.md', 'secret.md']);

  choose(included, 'draft');
  expect(excluded()).toEqual(['draft.md', 'secret.md']);

  choose(join(folder, '.git', 'config.worktree'), 'doc');
  expect(excluded()).toEqual(['doc.md', 'secret.md']);
});

test('an empty .git folder and the ceiling mean the same with and without Git', async () => {
  initRepository(root, 'doc.md');
  execFileSync(gitExecutable(), ['config', 'mailmap.file', '//server.invalid/share/x'], {
    cwd: root,
    stdio: 'ignore',
  });
  mkdirSync(join(folder, '.git', 'info'), { recursive: true });
  writeFileSync(join(folder, '.git', 'info', 'exclude'), 'secret.md\n');
  expect(await openEveryWay()).toMatchObject({
    ruleFiles: [
      join(folder, '.gitignore'),
      join(root, '.git', 'info', 'exclude'),
      join(root, '.gitignore'),
    ],
    excluded: everyWay('doc.md', 'draft.md', 'global.md'),
    gitStartedInFolder: false,
  });

  vi.stubEnv('GIT_CEILING_DIRECTORIES', root);

  expect(await openEveryWay()).toMatchObject({
    ruleFiles: [join(folder, '.gitignore')],
    excluded: everyWay('draft.md'),
    gitStartedInFolder: true,
  });
});

test.skipIf(process.platform === 'win32')(
  'core.excludesfile on a share applies when the user set it and not when the folder did',
  async () => {
    initRepository();
    const onShare = `/${join(root, 'share-ignore')}`;
    writeFileSync(onShare, 'doc.md\n');
    nameUserIgnoreFile(onShare);
    expect((await openEveryWay()).excluded).toEqual(everyWay('doc.md', 'draft.md', 'secret.md'));

    nameUserIgnoreFile(join(root, 'xdg', 'git', 'ignore'));
    git('config', '--local', 'core.excludesfile', onShare);
    expect((await openEveryWay()).excluded).toEqual(everyWay('draft.md', 'global.md', 'secret.md'));
  },
);

test.each(['GIT_DIR', 'GIT_COMMON_DIR'])(
  'the rules of a folder come from its own repository when %s names another',
  async (name) => {
    initRepository();
    const other = join(root, 'other');
    initRepository(other, 'doc.md');
    vi.stubEnv(name, join(other, '.git'));

    expect(await openEveryWay()).toMatchObject({
      ruleFiles: [join(folder, '.gitignore'), join(folder, '.git', 'info', 'exclude')],
      excluded: everyWay('draft.md', 'global.md', 'secret.md'),
    });
  },
);

test.skipIf(process.platform === 'win32')(
  'core.excludesfile of a folder applies inside a home folder on a share and not beside it',
  async () => {
    initRepository();
    mkdirSync(join(root, 'home'));
    vi.stubEnv('HOME', `/${join(root, 'home')}`);
    writeFileSync(join(root, 'home', 'ignore'), 'doc.md\n');
    writeFileSync(join(root, 'ignore'), 'doc.md\n');

    git('config', '--local', 'core.excludesfile', '~/ignore');
    expect((await openEveryWay()).excluded).toEqual(everyWay('doc.md', 'draft.md', 'secret.md'));

    git('config', '--local', 'core.excludesfile', '~/../ignore');
    expect((await openEveryWay()).excluded).toEqual(everyWay('draft.md', 'global.md', 'secret.md'));
  },
);
