import { useEffect, useEffectEvent, useState } from 'react';
import { useLocalFilesConfirmed } from './brain-capabilities';
import type { Brain } from './brain-paths';
import { getShownBrain } from './brain-scope';
import { readShownLocalBrainFolder } from './local-brain-folder';
import { usePinnedPlace } from './pinned-place';
import { shownLocalBrainFolder, useShownLocalBrainFolder } from './shown-brain-listing';

function currentWindow(): Window | undefined {
  return typeof window === 'undefined' ? undefined : window;
}

export function useBrain({
  onUnreadable,
}: {
  readonly onUnreadable?: () => void;
} = {}): Brain | null {
  const pinned = usePinnedPlace();
  const listedFolder = useShownLocalBrainFolder({ load: pinned !== null && pinned.brain === null });
  const listed = syncBrain(currentWindow(), listedFolder);
  const listedKnown = listed !== null;
  const localFiles = useLocalFilesConfirmed();
  const [fetched, setFetched] = useState<Brain | null>(null);

  const reportUnreadable = useEffectEvent(() => onUnreadable?.());

  useEffect(() => {
    if (listedKnown || !localFiles) return;

    let active = true;
    readShownLocalBrainFolder()
      .then((folder) => {
        if (!active) return;
        if (folder === undefined) reportUnreadable();
        else setFetched(folder);
      })
      .catch((err) => {
        console.warn('[useBrain] reading the local brain failed:', err);
        if (active) reportUnreadable();
      });
    return () => {
      active = false;
    };
  }, [listedKnown, localFiles]);

  if (pinned !== null) return pinned.brain ?? brainAt(currentWindow(), listedFolder);
  return listed ?? fetched;
}

export function resolveSyncBrain(windowLike: Window | undefined = currentWindow()): Brain | null {
  return syncBrain(windowLike, shownLocalBrainFolder());
}

function syncBrain(windowLike: Window | undefined, folder: string | null): Brain | null {
  const okDesktop = windowLike?.okDesktop;
  if (!okDesktop) return null;
  const pathSeparator = okDesktop.platform === 'win32' ? '\\' : '/';
  const shown = getShownBrain();
  if (shown?.kind === 'lone-file')
    return { contentDir: folderHolding(shown.path, pathSeparator), pathSeparator };
  return brainAt(windowLike, folder);
}

function brainAt(windowLike: Window | undefined, folder: string | null): Brain | null {
  const okDesktop = windowLike?.okDesktop;
  if (!okDesktop || folder === null) return null;
  return { contentDir: folder, pathSeparator: okDesktop.platform === 'win32' ? '\\' : '/' };
}

function folderHolding(path: string, separator: '/' | '\\'): string {
  const folder = path.slice(0, path.lastIndexOf(separator));
  return folder === '' || folder.endsWith(':') ? `${folder}${separator}` : folder;
}
