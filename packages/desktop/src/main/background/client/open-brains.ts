import type { BrainRef, DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { AppWindowEntry } from '@inkeep/openknowledge-core/server';

function shownBrainEntries(
  brains: readonly BrainRef[],
  localFolder: (brain: DeviceBrainId) => string | null,
): AppWindowEntry[] {
  return brains.flatMap((brain): AppWindowEntry[] => {
    if (brain.host === 'cloud')
      return [{ kind: 'cloud', origin: brain.account.server, brainId: brain.brainId }];
    const folder = localFolder(brain.brainId);
    return folder === null ? [] : [{ kind: 'local', path: folder }];
  });
}

export interface ShownBrainsSource {
  shownBrains(): readonly BrainRef[];
  onChange(listener: () => void): () => void;
}

export interface LocalFoldersSource {
  folderOf(brain: DeviceBrainId): string | null;
  onReady(listener: (brain: DeviceBrainId) => void): () => void;
}

export function reportShownBrains(deps: {
  readonly shown: ShownBrainsSource;
  readonly folders: LocalFoldersSource;
  readonly report: (brains: readonly AppWindowEntry[]) => void;
}): () => void {
  let reported = JSON.stringify([]);
  const send = () => {
    const brains = shownBrainEntries(deps.shown.shownBrains(), (brain) =>
      deps.folders.folderOf(brain),
    );
    const digest = JSON.stringify(brains);
    if (digest === reported) return;
    reported = digest;
    deps.report(brains);
  };
  const stops = [deps.shown.onChange(send), deps.folders.onReady(send)];
  return () => {
    for (const stop of stops) stop();
  };
}
