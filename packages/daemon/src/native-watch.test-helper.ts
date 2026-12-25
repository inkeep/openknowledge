import { onTestFinished, vi } from 'vitest';
import type { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import * as folderWatcher from './folder-watcher.ts';

export function nativeWatchStandIn({ holdFirstRecovery = false } = {}) {
  type CoreOptions = Parameters<typeof subscribeCoreFolderChanges>[0];
  const live = new Set<CoreOptions>();
  const recovered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  if (!holdFirstRecovery) released.resolve();
  const watcher = vi.spyOn(folderWatcher, 'startFolderWatcher').mockImplementation((config) => {
    if (config.createIgnored === undefined)
      throw new Error('the native watcher stand-in needs a watcher that can rescan');
    return folderWatcher.startFolderWatcherWithBackend(
      {
        ...config,
        onRescan: async () => {
          await config.onRescan?.();
          recovered.resolve();
          await released.promise;
        },
      },
      {
        kind: 'native',
        subscribe: async (options) => {
          live.add(options);
          return {
            close: async () => {
              live.delete(options);
            },
          };
        },
      },
    );
  });
  onTestFinished(() => watcher.mockRestore());
  const send = (filename: string | null): void => {
    if (live.size !== 1)
      throw new Error(`expected one live native subscription, found ${live.size}`);
    for (const options of live) options.onEvent('change', filename);
  };
  return {
    hear: (paths: readonly string[]): void => {
      for (const path of paths) send(path);
    },
    loseEvents: (): void => send(null),
    recovered: recovered.promise,
    release: (): void => released.resolve(),
  };
}
