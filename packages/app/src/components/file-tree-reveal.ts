import type { FileTree as PierreFileTreeModel } from '@pierre/trees';
import type { RefObject } from 'react';

type RevealModel = Pick<PierreFileTreeModel, 'getFocusedPath' | 'scrollToPath'>;
type ScrolledModel = Pick<PierreFileTreeModel, 'getFileTreeContainer'>;

export interface FileTreeReveal {
  readonly path: string;
  scrollTop: number | undefined;
}

export function revealActiveRow(model: RevealModel, activeTreePath: string): void {
  if (model.getFocusedPath() !== activeTreePath) return;
  model.scrollToPath(activeTreePath, { offset: 'nearest', focus: false });
}

function treeScrollTop(model: ScrolledModel): number | undefined {
  return model
    .getFileTreeContainer()
    ?.shadowRoot?.querySelector('[data-file-tree-virtualized-scroll]')?.scrollTop;
}

export function recordRevealOnceDrawn(
  model: ScrolledModel,
  revealRef: RefObject<FileTreeReveal | null>,
  path: string,
): void {
  const reveal: FileTreeReveal = { path, scrollTop: treeScrollTop(model) };
  revealRef.current = reveal;
  queueMicrotask(() => {
    reveal.scrollTop = treeScrollTop(model);
  });
}

export function unscrolledRevealPath(
  model: ScrolledModel,
  reveal: FileTreeReveal | null,
): string | null {
  return reveal !== null && reveal.scrollTop === treeScrollTop(model) ? reveal.path : null;
}
