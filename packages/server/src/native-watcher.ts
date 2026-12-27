import type { NativeWatcherBackend } from './parcel-subscription.ts';
import * as windowsFolderWatch from './windows-folder-watch.ts';

export async function loadNativeWatcher(
  platform: NodeJS.Platform = process.platform,
): Promise<NativeWatcherBackend> {
  return platform === 'win32' ? windowsFolderWatch : import('@parcel/watcher');
}
