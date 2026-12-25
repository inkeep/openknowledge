import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BUNDLE_POLL_MS, npmCommandOf, readHostBundle, watchHostBundle } from './bundle-watch.ts';

let root: string;
let close: (() => void) | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-bundle-watch-'));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(() => {
  close?.();
  close = undefined;
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

test('a replacement immediately after registration is observed on the first poll', () => {
  const path = join(root, 'app.asar');
  writeFileSync(path, 'first');
  utimesSync(path, 10, 10);
  const replaced = vi.fn();
  close = watchHostBundle(path, replaced, vi.fn()).stop;
  writeFileSync(path, 'replacement');
  utimesSync(path, 20, 20);
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).toHaveBeenCalledOnce();
});

test('a replacement between the baseline taken when the process starts and the watch starting is observed at its first check', () => {
  const path = join(root, 'app.asar');
  const replacement = join(root, 'replacement.asar');
  writeFileSync(path, 'first');
  utimesSync(path, 10, 10);
  const atStart = readHostBundle(path);
  writeFileSync(replacement, 'replacement');
  utimesSync(replacement, 10, 10);
  renameSync(replacement, path);
  const replaced = vi.fn();
  const watch = watchHostBundle(path, replaced, vi.fn(), atStart);
  close = watch.stop;
  watch.check();
  expect(replaced).toHaveBeenCalledOnce();
});

test('atomic replacement with the same modification time is observed', () => {
  const path = join(root, 'app.asar');
  const replacement = join(root, 'replacement.asar');
  writeFileSync(path, 'first');
  utimesSync(path, 10, 10);
  const replaced = vi.fn();
  close = watchHostBundle(path, replaced, vi.fn()).stop;
  writeFileSync(replacement, 'replacement');
  utimesSync(replacement, 10, 10);
  renameSync(replacement, path);
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).toHaveBeenCalledOnce();
});

test('unchanged bundles and changes after disposal do not restart the host', () => {
  const path = join(root, 'app.asar');
  writeFileSync(path, 'first');
  const replaced = vi.fn();
  close = watchHostBundle(path, replaced, vi.fn()).stop;
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).not.toHaveBeenCalled();
  close();
  rmSync(path);
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).not.toHaveBeenCalled();
});

test('a bundle removed during replacement is observed', () => {
  const path = join(root, 'app.asar');
  writeFileSync(path, 'first');
  const replaced = vi.fn();
  close = watchHostBundle(path, replaced, vi.fn()).stop;
  rmSync(path);
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).toHaveBeenCalledOnce();
});

test.skipIf(process.platform === 'win32')(
  'a failed inspection preserves its last observation until inspection recovers',
  () => {
    const path = join(root, 'app.asar');
    writeFileSync(path, 'first');
    utimesSync(path, 10, 10);
    const replaced = vi.fn();
    const log = vi.fn();
    close = watchHostBundle(path, replaced, log).stop;
    rmSync(path);
    symlinkSync(path, path);
    vi.advanceTimersByTime(BUNDLE_POLL_MS * 2);
    expect(replaced).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    rmSync(path);
    writeFileSync(path, 'replacement');
    utimesSync(path, 20, 20);
    vi.advanceTimersByTime(BUNDLE_POLL_MS);
    expect(replaced).toHaveBeenCalledOnce();
  },
);

function npmInstall(kind: 'global' | 'local', platform: 'linux' | 'win32') {
  const prefix = join(realpathSync.native(root), 'prefix');
  const modules = join(prefix, ...(platform === 'win32' ? [] : ['lib']), 'node_modules');
  const entry = join(modules, '@inkeep', 'openknowledge', 'dist', 'cli.mjs');
  const folder =
    kind === 'local' ? join(modules, '.bin') : platform === 'win32' ? prefix : join(prefix, 'bin');
  const command = join(folder, platform === 'win32' ? 'openknowledge.cmd' : 'openknowledge');
  const putCommand = () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(command, '');
  };
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, '');
  putCommand();
  return { entry, command, putCommand };
}

test.each([
  ['global', 'linux'],
  ['global', 'win32'],
  ['local', 'linux'],
  ['local', 'win32'],
] as const)(
  'the command of a %s npm install on %s is found from its program, also while npm has it aside',
  (kind, platform) => {
    const install = npmInstall(kind, platform);
    expect(npmCommandOf(install.entry, platform)).toBe(install.command);
    rmSync(install.command);
    expect(npmCommandOf(install.entry, platform)).toBe(install.command);
  },
);

test('a program outside an npm install has no command to watch', () => {
  const checkout = join(root, 'packages', 'cli', 'dist', 'cli.mjs');
  mkdirSync(dirname(checkout), { recursive: true });
  writeFileSync(checkout, '');
  expect(npmCommandOf(checkout, 'linux')).toBeNull();
});

test('an npm install counts as replaced once npm has put its command back, not while it is under way, and not when npm undoes one that failed', () => {
  const { command, putCommand } = npmInstall('global', 'linux');
  const aside = join(root, '.openknowledge-retired');
  const replaced = vi.fn();
  close = watchHostBundle(command, replaced, vi.fn(), undefined, false).stop;

  renameSync(command, aside);
  vi.advanceTimersByTime(BUNDLE_POLL_MS * 2);
  renameSync(aside, command);
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).not.toHaveBeenCalled();

  renameSync(command, aside);
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  putCommand();
  vi.advanceTimersByTime(BUNDLE_POLL_MS);
  expect(replaced).toHaveBeenCalledOnce();
});
