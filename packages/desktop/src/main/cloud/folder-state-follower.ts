import type { FolderStateChange } from '@inkeep/openknowledge-daemon/bindings';
import type { AssetDropRegistry } from './asset-drops.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';

export interface FolderStateFollowerDeps {
  readonly relay: Pick<AssetStatusRelay, 'forget'>;
  readonly drops: Pick<AssetDropRegistry, 'forget'>;
  readonly signedInAccountOn: (brainUrl: string) => string | null;
  readonly onBindingChange: (event: FolderStateChange) => void;
}

interface ShownFolder {
  readonly folder: string;
  readonly account: string | null;
}

export function followFolderState(
  deps: FolderStateFollowerDeps,
): (event: FolderStateChange) => void {
  const shownByBrain = new Map<string, ShownFolder>();
  return (event) => {
    const { projectUrl: brainUrl, state } = event;
    const shown = shownByBrain.get(brainUrl);
    const signedIn = deps.signedInAccountOn(brainUrl);
    if (state === null) {
      shownByBrain.delete(brainUrl);
      const account = event.principalId ?? (shown === undefined ? signedIn : shown.account);
      if (account !== null) {
        deps.relay.forget(brainUrl, 'folder', account);
        if (!event.bindingRetained)
          deps.drops.forget(brainUrl, 'folder', account, event.folder ?? shown?.folder);
      }
      deps.onBindingChange(event);
      return;
    }
    if (shown?.folder === state.folder && shown.account === signedIn) return;
    shownByBrain.set(brainUrl, { folder: state.folder, account: signedIn });
    if (shown !== undefined && shown.account !== null)
      deps.relay.forget(brainUrl, 'folder', shown.account);
    deps.onBindingChange(event);
  };
}
