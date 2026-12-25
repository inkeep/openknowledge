import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ownedShadowRepo } from './git-cleanup.ts';
import { removeOkPathsFromGitExclude } from './git-exclude.ts';

const watch = await vi.hoisted(async () => {
  const { NetworkShareWatch } = await import(
    '../../../../test-support/network-share-watch.test-helper.ts'
  );
  return new NetworkShareWatch();
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, ...watch.files(actual) };
});

const NETWORK = '//server.invalid/share/notes';
const RULES = '.openknowledge/\nprivate.env\n';

let root = '';
let brain = '';

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-git-cleanup-')));
  brain = join(root, 'notes');
  mkdirSync(brain);
  for (const name of Object.keys(process.env)) {
    if (/^GIT_/i.test(name)) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'no-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  watch.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  expect(watch.reachedShare).toEqual([]);
});

function gitDirectory(path: string, worktree: string): string {
  for (const name of ['objects', 'refs', 'info']) mkdirSync(join(path, name), { recursive: true });
  writeFileSync(join(path, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(path, 'info', 'exclude'), RULES);
  writeFileSync(join(path, 'config'), `[core]\n\tworktree = ${JSON.stringify(worktree)}\n`);
  return path;
}

test('uninstall edits the exclude file of a separate Git folder that names the brain', () => {
  gitDirectory(join(root, 'state'), '../notes');
  writeFileSync(join(brain, '.git'), 'gitdir: ../state\n');

  expect(removeOkPathsFromGitExclude(brain, ['.openknowledge/']).kind).toBe('updated');
  expect(readFileSync(join(root, 'state', 'info', 'exclude'), 'utf-8')).toBe('private.env\n');
});

test.each(process.platform === 'win32' ? ['a setting'] : ['a setting', 'a link'])(
  'uninstall opens no network path that %s in a separate Git folder names',
  (place) => {
    if (place === 'a link') symlinkSync(NETWORK, join(root, 'share'));
    const state = gitDirectory(join(root, 'state'), place === 'a link' ? '../share' : NETWORK);
    writeFileSync(join(brain, '.git'), 'gitdir: ../state\n');

    expect(removeOkPathsFromGitExclude(brain, ['.openknowledge/'])).toEqual({
      kind: 'no-exclude',
      reason: 'unverified',
    });
    expect(readFileSync(join(state, 'info', 'exclude'), 'utf-8')).toBe(RULES);
  },
);

test('uninstall opens no network path that the history folder of a brain names', () => {
  gitDirectory(join(brain, '.git'), brain);
  rmSync(join(brain, '.git', 'config'));
  const shadow = gitDirectory(join(brain, '.git', 'ok'), brain);
  expect(ownedShadowRepo(brain)).toBe(shadow);

  gitDirectory(shadow, NETWORK);

  expect(ownedShadowRepo(brain)).toBeNull();
});
