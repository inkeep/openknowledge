import type { Node as PmNode } from '@tiptap/pm/model';
import type { EditorState, Selection, Transaction } from '@tiptap/pm/state';
import {
  absolutePositionToRelativePosition,
  getRelativeSelection,
  type ProsemirrorBinding,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from '@tiptap/y-tiptap';
import { type Doc, RelativePosition, type XmlFragment } from 'yjs';

export interface YSyncPositions {
  readonly doc: Doc;
  readonly type: XmlFragment;
  readonly binding: ProsemirrorBinding & {
    selectionBeforeEdit: ReturnType<typeof getRelativeSelection> | null;
  };
}

export function ySyncPositions(state: EditorState): YSyncPositions | null {
  const sync: Partial<YSyncPositions> | undefined = ySyncPluginKey.getState(state);
  if (sync?.doc === undefined || sync.type === undefined || sync.binding === undefined) return null;
  return { doc: sync.doc, type: sync.type, binding: sync.binding };
}

export function writeToSharedPage(state: EditorState, pages: readonly PmNode[]): void {
  const sync = ySyncPositions(state);
  if (!sync) return;
  const { binding, doc } = sync;
  binding.mux(() => {
    binding.selectionBeforeEdit = getRelativeSelection(binding, state);
    doc.transact(() => {
      for (const page of pages) binding._prosemirrorChanged(page);
    }, ySyncPluginKey);
  });
}

export function writeBeforeDispatch(
  state: EditorState,
  transaction: Transaction,
  between: PmNode,
): void {
  const isAccepted = state.plugins.every(
    (plugin) => plugin.spec.filterTransaction?.call(plugin, transaction, state) ?? true,
  );
  if (isAccepted) writeToSharedPage(state, [between, transaction.doc]);
}

export function isYSyncTransaction(tr: Transaction): boolean {
  return tr.getMeta(ySyncPluginKey) !== undefined;
}

export function toRelativePosition(sync: YSyncPositions, pos: number): RelativePosition {
  return absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping);
}

export function toAbsolutePosition(sync: YSyncPositions, pos: RelativePosition): number | null {
  return relativePositionToAbsolutePosition(sync.doc, sync.type, pos, sync.binding.mapping);
}

export function afterNode(
  sync: YSyncPositions,
  node: PmNode,
  end: number,
): RelativePosition | null {
  for (const [type, shown] of sync.binding.mapping) {
    if (shown !== node || !type._item) continue;
    const behind = new RelativePosition(null, null, type._item.id, -1);
    if (toAbsolutePosition(sync, behind) === end) return behind;
  }
  return null;
}

export interface SelectionPlace {
  readonly anchor: RelativePosition;
  readonly head: RelativePosition;
}

export function selectionPlace(
  state: EditorState,
  { anchor, head }: Selection = state.selection,
): SelectionPlace | undefined {
  const sync = ySyncPositions(state);
  if (sync === null) return undefined;
  return { anchor: toRelativePosition(sync, anchor), head: toRelativePosition(sync, head) };
}

export function positionsAt(
  state: EditorState,
  place: SelectionPlace | undefined,
): { readonly anchor: number; readonly head: number } | null {
  const sync = ySyncPositions(state);
  if (sync === null || place === undefined) return null;
  const anchor = toAbsolutePosition(sync, place.anchor);
  const head = toAbsolutePosition(sync, place.head);
  return anchor === null || head === null ? null : { anchor, head };
}

export function beforeAnchoredItem(pos: RelativePosition): RelativePosition | null {
  return pos.item === null ? null : new RelativePosition(pos.type, pos.tname, pos.item, 0);
}
