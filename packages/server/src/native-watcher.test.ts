import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { loadNativeWatcher } from './native-watcher.ts';

const parcel = vi.hoisted(() => ({ loads: 0 }));

vi.mock('@parcel/watcher', () => {
  parcel.loads += 1;
  return { subscribe: async () => ({ unsubscribe: async () => {} }) };
});

test('Windows watches folders without loading @parcel/watcher, which every other platform still loads', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-native-watcher-')));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));

  const windows = await loadNativeWatcher('win32');
  const subscription = await windows.subscribe(folder, () => {});
  await subscription.unsubscribe();
  expect(parcel.loads).toBe(0);

  await loadNativeWatcher('darwin');
  expect(parcel.loads).toBe(1);
});
