import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FSWatcher } from 'chokidar';
import { expect, onTestFinished, test, vi } from 'vitest';

test('a late directory read consumes its own missed changes without retiring a newer read', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const watcher = new FSWatcher();
  const key = 'directory-read';
  try {
    const first = watcher._throttle('readdir', key, 1_000);
    if (first === false) throw new Error('The first directory read was not admitted');
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    const second = watcher._throttle('readdir', key, 1_000);
    if (second === false) throw new Error('The newer directory read was not admitted');
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    expect(first.clear()).toBe(2);
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    expect(first.clear()).toBe(0);
    expect(watcher._throttle('readdir', key, 1_000)).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second.clear()).toBe(3);
    expect(second.clear()).toBe(0);
  } finally {
    await watcher.close();
  }
});

async function watchLargeFolder(existing: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-chokidar-burst-')));
  const folder = join(root, 'large');
  mkdirSync(folder);
  const watcher = new FSWatcher();
  onTestFinished(async () => {
    await watcher.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (let index = 0; index < existing; index++) writeFileSync(join(folder, `old-${index}.md`), '');
  const listedAt: number[] = [];
  const list = watcher._readdirp.bind(watcher);
  watcher._readdirp = (path, options) => {
    if (path === folder) listedAt.push(performance.now());
    return list(path, options);
  };
  const events: string[] = [];
  for (const kind of ['add', 'unlink', 'unlinkDir'] as const)
    watcher.on(kind, (path) => events.push(`${kind} ${path}`));
  const ready = new Promise<void>((resolve) => watcher.once('ready', () => resolve()));
  watcher.add(root);
  await ready;
  listedAt.length = 0;
  const reported = (event: string) =>
    vi.waitFor(() => expect(events).toContain(event), { timeout: 10_000 });
  return { folder, listedAt, reported };
}

test('a burst of new files in a large folder spaces out its listings and still reports every file', async () => {
  const existing = 200;
  const { folder, listedAt, reported } = await watchLargeFolder(existing);

  const added = Array.from({ length: 40 }, (_, index) => join(folder, `new-${index}.md`));
  const [first = '', ...rest] = added;
  writeFileSync(first, '');
  await reported(`add ${first}`);
  for (const path of rest) {
    writeFileSync(path, '');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  for (const path of added) await reported(`add ${path}`);
  const spacing = listedAt.slice(1).map((at, index) => at - (listedAt[index] ?? 0));
  expect(spacing).not.toEqual([]);
  expect(Math.min(...spacing)).toBeGreaterThanOrEqual(existing - 1);
});

test('a file that takes the name of a large folder removed between its listings is reported when deleted', async () => {
  const { folder, reported } = await watchLargeFolder(600);
  const first = join(folder, 'first.md');
  writeFileSync(first, '');
  await reported(`add ${first}`);
  writeFileSync(join(folder, 'second.md'), '');
  await new Promise((resolve) => setTimeout(resolve, 100));
  rmSync(folder, { recursive: true });
  await reported(`unlinkDir ${folder}`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  writeFileSync(folder, 'now a file');
  await reported(`add ${folder}`);
  rmSync(folder);
  await reported(`unlink ${folder}`);
}, 30_000);
