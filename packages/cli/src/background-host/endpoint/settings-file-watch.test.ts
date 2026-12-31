import { pbkdf2 } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { watchSettingsFile } from './settings-file-watch.ts';

let folder: string;

beforeEach(() => {
  const made = mkdtempSync(join(tmpdir(), 'ok-settings-file-watch-'));
  folder = made;
  onTestFinished(() => rmSync(made, { recursive: true, force: true }));
});

function watched(path: string) {
  const watcher = new EventEmitter();
  const changed = vi.fn(() => watcher.emit('changed'));
  const watch = watchSettingsFile(path, changed);
  onTestFinished(() => watch.close());
  return { changed, told: () => once(watcher, 'changed') };
}

test('a settings file made right after the watch starts is noticed while Node’s background threads are busy', async () => {
  const settingsPath = join(folder, 'settings.yml');
  const backgroundThreads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
  const busy = Array.from({ length: backgroundThreads }, () =>
    promisify(pbkdf2)('password', 'salt', 200_000, 64, 'sha512'),
  );
  onTestFinished(async () => void (await Promise.all(busy)));
  const settings = watched(settingsPath);
  const told = settings.told();

  writeFileSync(settingsPath, 'appearance:\n  theme: dark\n');

  await told;
  expect(settings.changed).toHaveBeenCalledOnce();
});

test('a settings file that stays missing is not reported', async () => {
  const missing = watched(join(folder, 'missing.yml'));
  const editedPath = join(folder, 'edited.yml');
  const edited = watched(editedPath);

  for (const theme of ['dark', 'light']) {
    const told = edited.told();
    writeFileSync(editedPath, `appearance:\n  theme: ${theme}\n`);
    await told;
  }

  expect(missing.changed).not.toHaveBeenCalled();
});
