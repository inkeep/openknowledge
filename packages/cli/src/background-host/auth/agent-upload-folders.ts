import type { DesktopProduct } from '@inkeep/openknowledge-core';
import type { AgentUploadFolders } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  backgroundHostPaths,
  cloudBrainBoundFolders,
  uploadsRoot,
} from '@inkeep/openknowledge-core/server';

type HostUploadFolders =
  | ({ readonly kind: 'folders' } & AgentUploadFolders)
  | { readonly kind: 'unavailable' };

export function hostUploadFolders(options: {
  readonly product: DesktopProduct;
  readonly home: string;
  readonly unreadable: (registry: {
    readonly registryPath: string;
    readonly detail: string;
  }) => void;
}): (brainUrl: string) => HostUploadFolders {
  const { stateRoot } = backgroundHostPaths(options.product, options.home);
  const uploads = uploadsRoot(options.product, options.home);
  return (brainUrl) => {
    const bound = cloudBrainBoundFolders(brainUrl, stateRoot);
    if (bound.kind === 'read') return { kind: 'folders', synced: bound.folders, uploads };
    options.unreadable({ registryPath: bound.registryPath, detail: bound.detail });
    return { kind: 'unavailable' };
  };
}
