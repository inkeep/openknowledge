import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { pageEvent } from './page-event';

export const {
  emit: emitFileTreeMenuActionDelete,
  subscribe: subscribeToFileTreeMenuActionDelete,
} = pageEvent<ResolvedNavigationTarget>('openknowledge:file-tree-menu-action-delete');

export const {
  emit: emitFileTreeMenuActionDuplicate,
  subscribe: subscribeToFileTreeMenuActionDuplicate,
} = pageEvent<ResolvedNavigationTarget>('openknowledge:file-tree-menu-action-duplicate');

interface RenameRequest {
  readonly target: ResolvedNavigationTarget;
  readonly nextName: string | undefined;
}

const fileTreeRename = pageEvent<RenameRequest>('openknowledge:file-tree-menu-action-rename');

export function emitFileTreeMenuActionRename(
  target: ResolvedNavigationTarget,
  nextName?: string,
): void {
  fileTreeRename.emit({ target, nextName });
}

export function subscribeToFileTreeMenuActionRename(
  onRequest: (target: ResolvedNavigationTarget, nextName?: string) => void,
): () => void {
  return fileTreeRename.subscribe(({ target, nextName }) => onRequest(target, nextName));
}
