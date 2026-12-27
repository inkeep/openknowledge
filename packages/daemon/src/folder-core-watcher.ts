import type { WatchEventType } from 'node:fs';
import {
  createResubscriber,
  type NativeFolderSubscription,
  watcherClock,
  watchRecursively,
} from '@inkeep/openknowledge-server';

interface CoreFolderWatcherOptions {
  readonly folder: string;
  readonly onEvent: (eventType: WatchEventType, filename: string | null) => void;
  readonly onError: (error: unknown) => void;
  readonly onRescan: () => void;
}

export async function subscribeCoreFolderChanges(
  options: CoreFolderWatcherOptions,
): Promise<NativeFolderSubscription> {
  const resubscriber = createResubscriber({
    clock: watcherClock(),
    root: options.folder,
    backendName: 'windows-node',
    coverageWhileLost: 'folder changes require a rescan before synchronization resumes',
    subscribe: async (generation) => {
      const watching = watchRecursively(
        options.folder,
        (eventType, filename) => {
          if (resubscriber.isLive(generation)) options.onEvent(eventType, filename);
        },
        (error) => {
          if (!resubscriber.isLive(generation)) return;
          resubscriber.lost('error', generation, error);
          options.onError(error);
        },
      );
      return { unsubscribe: () => watching.close() };
    },
    onResubscribed: options.onRescan,
  });
  await resubscriber.start();
  let closePromise: Promise<void> | null = null;
  return { close: () => (closePromise ??= resubscriber.close()) };
}
