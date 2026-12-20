import type { CloudFolderStateEvent } from '@inkeep/openknowledge-core/desktop-bridge';
import type { AssetDropRegistry } from './asset-drops.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';

export interface FolderStateFollowerDeps {
  readonly relay: Pick<AssetStatusRelay, 'forget'>;
  readonly drops: Pick<AssetDropRegistry, 'forget'>;
  readonly onBindingChange: (event: CloudFolderStateEvent) => void;
}

export function followFolderState(
  deps: FolderStateFollowerDeps,
): (event: CloudFolderStateEvent) => void {
  const folderByBrain = new Map<string, string>();
  return (event) => {
    if (event.state === null) {
      folderByBrain.delete(event.projectUrl);
      deps.relay.forget(event.projectUrl, 'folder');
      if (!event.bindingRetained) deps.drops.forget(event.projectUrl, 'folder');
      deps.onBindingChange(event);
      return;
    }
    const previous = folderByBrain.get(event.projectUrl);
    if (previous === event.state.folder) return;
    folderByBrain.set(event.projectUrl, event.state.folder);
    if (previous !== undefined) deps.relay.forget(event.projectUrl, 'folder');
    deps.onBindingChange(event);
  };
}
