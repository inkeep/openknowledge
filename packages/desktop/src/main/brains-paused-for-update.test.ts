import { join } from 'node:path';
import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, test, vi } from 'vitest';
import { brainsPausedForUpdate, watchBrainsPausedForUpdate } from './brains-paused-for-update.ts';
import { cloudBrain } from './landing/references.test-helper.ts';

const OPENED_AT = '2026-12-18T12:00:00.000Z';

function urlOf(n: number): string {
  const brain = cloudBrain(n);
  return `${brain.server}/brains/${brain.brainId}`;
}

function syncedFolders() {
  const folders = new Map<string, string>();
  const refused = new Set<string>();
  const recents: { brain: ReturnType<typeof cloudBrain>; name: string; openedAt: string }[] = [];
  const deps = {
    bindings: () => [...folders].map(([projectUrl, folder]) => ({ projectUrl, folder })),
    folderState: (brainUrl: string): Pick<CloudFolderState, 'folder' | 'updateRequired'> | null => {
      const folder = folders.get(brainUrl);
      if (folder === undefined) return null;
      return refused.has(brainUrl) ? { folder, updateRequired: true } : { folder };
    },
    recentBrains: () => recents,
  };
  return {
    deps,
    read: () => brainsPausedForUpdate(deps),
    sync: (n: number, folder: string) => folders.set(urlOf(n), folder),
    stopSyncing: (n: number) => folders.delete(urlOf(n)),
    refuse: (n: number) => refused.add(urlOf(n)),
    accept: (n: number) => refused.delete(urlOf(n)),
    open: (n: number, name: string) =>
      recents.push({ brain: cloudBrain(n), name, openedAt: OPENED_AT }),
  };
}

describe('the brains Cloud stopped syncing because this app is too old', () => {
  test('are named as the app knows them, or by their folder when it was never opened here', () => {
    const r = syncedFolders();
    r.sync(1, join('/Users', 'ada', 'roadmap-notes'));
    r.sync(2, join('/Users', 'ada', 'Field notes'));
    r.open(1, 'Product Roadmap');
    r.refuse(1);
    r.refuse(2);
    expect(r.read()).toEqual(['Field notes', 'Product Roadmap']);
  });

  test('leave out a brain that still syncs and one whose folder is no longer linked', () => {
    const r = syncedFolders();
    r.sync(1, '/notes/one');
    r.sync(2, '/notes/two');
    r.sync(3, '/notes/three');
    for (const n of [1, 2, 3]) r.refuse(n);
    r.accept(2);
    r.stopSyncing(3);
    expect(r.read()).toEqual(['one']);
  });

  test.each(['before', 'after'])(
    'list a brain two accounts linked once, by the folder Cloud refused, when the other is linked %s it',
    (order) => {
      const r = syncedFolders();
      r.sync(1, '/notes/refused');
      r.refuse(1);
      const other = { projectUrl: urlOf(1), folder: '/notes/other-account' };
      const bindings = () =>
        order === 'before' ? [other, ...r.deps.bindings()] : [...r.deps.bindings(), other];
      expect(brainsPausedForUpdate({ ...r.deps, bindings })).toEqual(['refused']);
    },
  );

  test('announce a change only when the list changes', () => {
    const r = syncedFolders();
    r.sync(1, '/notes/one');
    const changed = vi.fn();
    const folderStateArrived = watchBrainsPausedForUpdate(r.read, changed);

    folderStateArrived();
    expect(changed).not.toHaveBeenCalled();

    r.refuse(1);
    folderStateArrived();
    folderStateArrived();
    expect(changed).toHaveBeenCalledTimes(1);

    r.accept(1);
    folderStateArrived();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
