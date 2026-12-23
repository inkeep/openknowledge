import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { GitMetadataWatch } from './git-metadata-watch.ts';

const WAIT = { timeout: 10_000, interval: 20 };

const checks = vi.hoisted(() => ({
  paths: [] as string[],
  hold: undefined as Promise<void> | undefined,
  held: 0,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: async (path: string, options: { bigint: true }) => {
      const hold = checks.hold;
      checks.paths.push(path);
      const answer = actual.stat(path, options);
      if (hold === undefined) return answer;
      await Promise.allSettled([answer]);
      checks.held += 1;
      await hold;
      return answer;
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  checks.paths.length = 0;
  checks.hold = undefined;
  checks.held = 0;
});

test.each(['create', 'remove'] as const)(
  'a polled path signals a %s immediately after registration from its registration snapshot',
  async (change) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-poll-baseline-')));
    const root = join(base, 'root');
    const target = join(base, '.git');
    mkdirSync(root);
    if (change === 'remove') mkdirSync(target);
    const signal = vi.fn();
    const watcher = new GitMetadataWatch({ pollMs: 20, onSignal: signal, onFailure: vi.fn() });
    try {
      watcher.update(root, [{ path: target, role: 'git-entry' }], []);
      expect(watcher.polledPathCount).toBe(1);
      expect(watcher.watchedDirectoryCount).toBe(0);
      if (change === 'create') mkdirSync(target);
      else rmSync(target, { recursive: true });
      await vi.waitFor(() => expect(signal).toHaveBeenCalledExactlyOnceWith('polled'), WAIT);
      if (change === 'create') rmSync(target, { recursive: true });
      else mkdirSync(target);
      await vi.waitFor(() => expect(signal).toHaveBeenCalledTimes(2), WAIT);
    } finally {
      watcher.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

function siblingFolders(names: readonly string[]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-poll-shared-')));
  const target = join(base, '.git');
  const watch = (name: string) => {
    const root = join(base, name);
    mkdirSync(root);
    const signal = vi.fn();
    const watcher = new GitMetadataWatch({ pollMs: 20, onSignal: signal, onFailure: vi.fn() });
    watcher.update(root, [{ path: target, role: 'git-entry' }], []);
    return { signal, watcher };
  };
  const folders = names.map(watch);
  return {
    target,
    watch,
    folders,
    dispose: () => {
      for (const { watcher } of folders) watcher.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test('folders under one parent check its .git entry once per interval between them', () => {
  vi.useFakeTimers();
  const { target, folders, dispose } = siblingFolders(['a', 'b', 'c']);
  try {
    vi.advanceTimersByTime(20);
    expect(checks.paths).toEqual([target]);
    for (const { watcher } of folders) watcher.close();
    vi.advanceTimersByTime(200);
    expect(checks.paths).toEqual([target]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    dispose();
  }
});

test('every folder sharing a check hears a change, until it closes', async () => {
  const { target, folders, dispose } = siblingFolders(['a', 'b', 'c']);
  const [a, b, c] = folders;
  try {
    mkdirSync(target);
    await vi.waitFor(() => {
      for (const { signal } of folders) expect(signal).toHaveBeenCalledExactlyOnceWith('polled');
    }, WAIT);
    a?.watcher.close();
    rmSync(target, { recursive: true });
    await vi.waitFor(() => {
      expect(b?.signal).toHaveBeenCalledTimes(2);
      expect(c?.signal).toHaveBeenCalledTimes(2);
    }, WAIT);
    expect(a?.signal).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
});

test('a folder that joins after a change but before the next check is not told about that change', async () => {
  const { target, watch, folders, dispose } = siblingFolders(['a']);
  try {
    mkdirSync(target);
    const late = watch('late');
    folders.push(late);
    await vi.waitFor(() => expect(folders[0]?.signal).toHaveBeenCalledOnce(), WAIT);
    expect(late.signal).not.toHaveBeenCalled();
    rmSync(target, { recursive: true });
    await vi.waitFor(() => expect(late.signal).toHaveBeenCalledOnce(), WAIT);
  } finally {
    dispose();
  }
});

test('a folder that joins while a check is in flight is not told about the change that check found', async () => {
  const { target, watch, folders, dispose } = siblingFolders(['a']);
  const inFlight = Promise.withResolvers<void>();
  try {
    mkdirSync(target);
    checks.hold = inFlight.promise;
    await vi.waitFor(() => expect(checks.held).toBe(1), WAIT);
    rmSync(target, { recursive: true });
    const late = watch('late');
    folders.push(late);
    checks.hold = undefined;
    inFlight.resolve();
    await vi.waitFor(() => expect(folders[0]?.signal).toHaveBeenCalledTimes(2), WAIT);
    expect(late.signal).not.toHaveBeenCalled();
    mkdirSync(target);
    await vi.waitFor(() => expect(late.signal).toHaveBeenCalledOnce(), WAIT);
  } finally {
    inFlight.resolve();
    dispose();
  }
});
