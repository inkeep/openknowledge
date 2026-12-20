import { basename } from 'node:path';
import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { brainKey } from '@inkeep/openknowledge-core/names';
import type { RecentBrain } from './state-store.ts';
import { cloudBrainOfUrl } from './url-scheme.ts';

interface PausedBrainsDeps {
  bindings(): readonly { readonly projectUrl: string }[];
  folderState(brainUrl: string): Pick<CloudFolderState, 'folder' | 'updateRequired'> | null;
  recentBrains(): readonly Pick<RecentBrain, 'brain' | 'name'>[];
}

export function brainsPausedForUpdate(deps: PausedBrainsDeps): readonly string[] {
  const brainUrls = new Set(deps.bindings().map(({ projectUrl }) => projectUrl));
  const names = new Map(deps.recentBrains().map(({ brain, name }) => [brainKey(brain), name]));
  return [...brainUrls]
    .flatMap((brainUrl) => {
      const state = deps.folderState(brainUrl);
      if (state?.updateRequired !== true) return [];
      const brain = cloudBrainOfUrl(brainUrl);
      const known = brain === null ? undefined : names.get(brainKey(brain));
      return [known ?? basename(state.folder)];
    })
    .sort((a, b) => a.localeCompare(b));
}

export function watchBrainsPausedForUpdate(
  read: () => readonly string[],
  changed: () => void,
): () => void {
  let announced = JSON.stringify([]);
  return () => {
    const current = JSON.stringify(read());
    if (current === announced) return;
    announced = current;
    changed();
  };
}
