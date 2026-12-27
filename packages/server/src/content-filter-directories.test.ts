import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createIgnoreRepository } from '../../../test-support/ignore-repository.test-helper.ts';
import {
  createContentFilter,
  createContentFilterAsync,
  IgnorePolicyUnavailableError,
} from './content-filter.ts';
import { createFolderRouteScope } from './folder-route-scope.ts';
import { getLogger } from './logger.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'directory-rules-')));
  createIgnoreRepository(root);
  mkdirSync(join(root, 'notes'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test.each([
  ['inner repository', true, '!*.md', '/draft.md', '', ''],
  ['inner config', true, '!*.md', '!keep.md', '', '*.md'],
  ['inner exception', true, '!*.md', '*.md', '!keep.md', ''],
  ['root exception', false, '!keep.md', '*.md', '', ''],
  ['global rules', false, '', '', '', 'draft.md'],
  ['broken config', false, '', '', '', 'draft.md'],
] as const)(
  'matches Git across ignore sources for %s',
  async (setup, nested, outer, info, inner, global) => {
    const dir = nested ? join(root, 'notes') : root;
    if (nested) createIgnoreRepository(dir);
    const globalRules = join(dir, '.git/user-ignore');
    writeFileSync(
      join(dir, setup === 'inner config' ? '.git/config' : '.git/empty-config'),
      `[core]\nexcludesFile = ${JSON.stringify(globalRules)}\n`,
    );
    writeFileSync(globalRules, global);
    writeFileSync(join(root, '.gitignore'), outer);
    writeFileSync(join(dir, '.git/info/exclude'), info);
    writeFileSync(join(root, 'notes/.gitignore'), inner);
    const names = ['draft.md', 'keep.md'];
    const ignored = execFileSync('git', ['check-ignore', '--stdin'], {
      cwd: dir,
      input: `${names.join('\n')}\n`,
      encoding: 'utf8',
    }).trim();
    expect(ignored).toBe('draft.md');
    if (setup === 'broken config')
      writeFileSync(join(dir, '.git/config'), '[core]\nbare = invalid\n');
    const options = { projectDir: root, contentDir: root, includeAssets: false };
    for (const filter of [
      createContentFilter(options),
      await createContentFilterAsync(options),
      createContentFilter({ ...options, liveIgnoreFiles: true }),
    ]) {
      expect
        .soft(names.filter((name) => filter.isExcluded(nested ? `notes/${name}` : name)))
        .toEqual([ignored]);
    }
  },
);

test('inner exclusions only narrow the files admitted by the containing folder', async () => {
  const dir = join(root, 'notes');
  createIgnoreRepository(dir);
  writeFileSync(join(root, '.gitignore'), 'private.md\n');
  writeFileSync(join(dir, '.git/info/exclude'), '*.md\n!private.md\n!keep.md\n');
  const opts = { projectDir: root, contentDir: dir, includeAssets: false };
  for (const filter of [createContentFilter(opts), await createContentFilterAsync(opts)]) {
    expect(filter.isExcluded('private.md')).toBe(true);
    expect(filter.isExcluded('draft.md')).toBe(true);
    expect(filter.isExcluded('keep.md')).toBe(false);
  }
  const live = createContentFilter({ ...opts, contentDir: root, liveIgnoreFiles: true });
  expect(live.isExcluded('notes/private.md')).toBe(true);
  expect(live.isExcluded('notes/draft.md')).toBe(true);
  expect(live.isExcluded('notes/keep.md')).toBe(false);
});

test('a leftover .git directory does not repeat a refusal from the enclosing repository', () => {
  mkdirSync(join(root, 'notes/.git'));
  writeFileSync(join(root, '.git/config'), '[core\n');
  writeFileSync(join(root, 'notes/.gitignore'), 'draft.md\n');
  const filter = createContentFilter({ projectDir: root, contentDir: root, includeAssets: false });
  expect(filter.isExcluded('notes/draft.md')).toBe(true);
});

test.each(['mailmap', 'alternates'])(
  'a refused %s leaves both nested ignore files in force',
  async (source) => {
    const dir = join(root, 'notes');
    createIgnoreRepository(dir);
    writeFileSync(join(dir, '.git/info/exclude'), 'draft.md\n');
    writeFileSync(join(dir, '.git/private'), 'secret.md\n');
    const config = '[core]\nexcludesFile = .git/private\n';
    writeFileSync(
      join(dir, '.git/config'),
      config + (source === 'mailmap' ? '[mailmap]\nfile = //server.invalid/share/map\n' : ''),
    );
    if (source === 'alternates') {
      mkdirSync(join(dir, '.git/objects/info'));
      writeFileSync(join(dir, '.git/objects/info/alternates'), '//server.invalid/share/objects\n');
    }
    const options = { projectDir: root, contentDir: root, includeAssets: false };
    for (const filter of [
      createContentFilter(options),
      await createContentFilterAsync(options),
      createContentFilter({ ...options, liveIgnoreFiles: true }),
    ]) {
      expect(filter.isExcluded('notes/draft.md')).toBe(true);
      expect(filter.isExcluded('notes/secret.md')).toBe(true);
      expect(filter.isExcluded('notes/keep.md')).toBe(false);
    }
  },
);

test('a refused mailmap cannot hide an unreadable nested ignore file', () => {
  const dir = join(root, 'notes');
  createIgnoreRepository(dir);
  writeFileSync(
    join(dir, '.git/config'),
    '[mailmap]\nfile = //server.invalid/share/map\n[core]\nexcludesFile = //server.invalid/share/private\n',
  );
  const filter = createContentFilter({
    projectDir: root,
    contentDir: root,
    includeAssets: false,
    liveIgnoreFiles: true,
  });
  expect(() => filter.isExcluded('notes/page.md')).toThrow(
    expect.objectContaining({
      gitFolder: 'notes',
      cause: { reason: 'network-path', file: 'config' },
    }),
  );
});

test('a local brain keeps readable rules beside a malformed config and warns once per repository', () => {
  const dir = join(root, 'notes');
  createIgnoreRepository(dir);
  writeFileSync(join(dir, '.git/config'), '[core\n');
  writeFileSync(join(dir, '.gitignore'), 'draft.md\n');
  writeFileSync(join(dir, '.git/info/exclude'), 'private.md\n');
  const other = join(root, 'other');
  createIgnoreRepository(other);
  writeFileSync(join(other, '.git/config'), '[core\n');
  const names = ['notes/draft.md', 'notes/keep.md', 'notes/private.md', 'other/keep.md'];
  const options = {
    projectDir: root,
    contentDir: root,
    includeAssets: false,
    liveIgnoreFiles: true,
  } as const;
  expect(() => createContentFilter(options).isExcluded(names[1])).toThrow(
    IgnorePolicyUnavailableError,
  );
  using warn = vi.spyOn(getLogger('content-filter'), 'warn');
  const skipping = createContentFilter({ ...options, skipUnreadableIgnoreFiles: true });
  expect
    .soft(names.filter((name) => skipping.isExcluded(name)))
    .toEqual(['notes/draft.md', 'notes/private.md']);
  expect(warn.mock.calls.map(([fields]) => fields)).toMatchObject([
    { cause: 'Git metadata is malformed (config)' },
    { cause: 'Git metadata is malformed (config)' },
  ]);
});

test('live repository rules follow a folder replaced by a file and back', () => {
  const dir = join(root, 'notes');
  createIgnoreRepository(dir);
  writeFileSync(join(dir, '.git/info/exclude'), '/draft.md\n');
  const filter = createContentFilter({
    projectDir: root,
    contentDir: root,
    liveIgnoreFiles: true,
    includeAssets: false,
  });
  expect(filter.isExcluded('notes/draft.md')).toBe(true);
  rmSync(dir, { recursive: true });
  writeFileSync(dir, 'file');
  expect(filter.isExcluded('notes/draft.md')).toBe(false);
  rmSync(dir);
  mkdirSync(dir);
  expect(filter.isExcluded('notes/draft.md')).toBe(false);
});

test('a directory exception wins over an earlier name match before loading nested rules', async () => {
  writeFileSync(join(root, '.gitignore'), '*\n!*/\n!*.md\n!*.png\n');
  const nested = join(root, 'notes/.gitignore');
  writeFileSync(nested, '/draft.md\n');
  for (const name of ['keep.md', 'draft.md', 'keep.png']) {
    writeFileSync(join(root, 'notes', name), 'fixture');
  }
  const options = {
    projectDir: root,
    contentDir: root,
    includeGitExcludes: false,
  };
  const eager = [createContentFilter(options), await createContentFilterAsync(options)];
  for (const filter of [
    ...eager,
    createContentFilter({ ...options, includeAssets: false, liveIgnoreFiles: true }),
  ]) {
    expect(filter.isDirExcluded('notes')).toBe(false);
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
  }
  const scope = createFolderRouteScope(root, { projectDir: root, liveIgnoreFiles: true });
  expect(scope.isIgnoredByRules('notes', 'dir')).toBe(false);
  expect(scope.isIgnoredByRules('notes', 'file')).toBe(true);

  for (const filter of eager) expect(filter.isExcluded('notes/keep.png')).toBe(false);
  for (const [rules, excluded] of [
    ['/draft.md\n/keep.md\n', true],
    ['/draft.md\n', false],
  ] as const) {
    writeFileSync(nested, rules);
    for (const filter of eager) {
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(filter.isExcluded('notes/keep.png')).toBe(excluded);
    }
  }
});

test.each(['info', 'global'])(
  'a directory excluded by %s gates its own rules until readmitted',
  (source) => {
    const global = join(root, '.git/global-ignore');
    writeFileSync(join(root, '.git/config'), `[core]\nexcludesFile = ${JSON.stringify(global)}\n`);
    const rules = source === 'info' ? join(root, '.git/info/exclude') : global;
    writeFileSync(rules, 'notes/\n');
    const nested = join(root, 'notes/.gitignore');
    writeFileSync(nested, '!/\n');
    const filter = createContentFilter({
      projectDir: root,
      contentDir: root,
      includeAssets: false,
      liveIgnoreFiles: true,
    });
    expect(filter.isExcluded('notes/keep.md')).toBe(true);
    rmSync(nested);
    mkdirSync(nested);
    expect(filter.isExcluded('notes/keep.md')).toBe(true);
    rmSync(nested, { recursive: true });
    writeFileSync(nested, '/draft.md\n');
    writeFileSync(rules, '');
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
    writeFileSync(rules, 'notes/\n');
    expect(filter.isExcluded('notes/keep.md')).toBe(true);
    writeFileSync(join(root, '.gitignore'), '!notes/\n');
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
  },
);

test('disabling the global exclusions file still applies repository rules', async () => {
  writeFileSync(join(root, '.git/config'), `[core]\nexcludesFile = ${JSON.stringify(devNull)}\n`);
  writeFileSync(join(root, '.git/info/exclude'), 'draft.md\n');
  const options = { projectDir: root, contentDir: root, includeAssets: false };
  for (const filter of [
    createContentFilter(options),
    await createContentFilterAsync(options),
    createContentFilter({ ...options, liveIgnoreFiles: true }),
  ]) {
    expect(filter.isExcluded('notes/draft.md')).toBe(true);
    expect(filter.isExcluded('notes/keep.md')).toBe(false);
  }
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a locked directory withholds its contents without blocking other folders',
  async () => {
    const locked = join(root, 'notes');
    writeFileSync(join(locked, '.gitignore'), 'draft.md\n');
    mkdirSync(join(root, 'open'));
    writeFileSync(join(root, 'open/keep.md'), 'fixture');
    const options = { projectDir: root, contentDir: root, includeGitExcludes: false };
    chmodSync(locked, 0o000);
    const filters = [];
    try {
      filters.push(createContentFilter(options), await createContentFilterAsync(options));
    } finally {
      chmodSync(locked, 0o700);
    }
    for (const filter of filters) {
      expect(filter.isExcluded('open/keep.md')).toBe(false);
      expect(filter.isExcluded('notes/draft.md')).toBe(true);
      expect(filter.isExcluded('notes/keep.md')).toBe(true);
      expect((await filter.rebuildIgnorePatterns()).ok).toBe(true);
      expect(filter.isExcluded('notes/draft.md')).toBe(true);
      expect(filter.isExcluded('notes/keep.md')).toBe(false);
    }
  },
);
