import type { Slice } from '@tiptap/pm/model';
import { NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

export function putDroppedPiece(
  view: EditorView,
  tr: Transaction,
  at: number,
  slice: Slice,
): boolean {
  const pos = tr.mapping.map(at);
  const node =
    slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1
      ? slice.content.firstChild
      : null;
  const before = tr.doc;
  if (node) tr.replaceRangeWith(pos, pos, node);
  else tr.replaceRange(pos, pos, slice);
  if (tr.doc.eq(before)) return false;
  const $pos = tr.doc.resolve(pos);
  if (node && NodeSelection.isSelectable(node) && $pos.nodeAfter?.sameMarkup(node)) {
    tr.setSelection(new NodeSelection($pos));
    return true;
  }
  let end = tr.mapping.map(at);
  tr.mapping.maps.at(-1)?.forEach((_from, _to, _newFrom, newTo) => {
    end = newTo;
  });
  const $end = tr.doc.resolve(end);
  tr.setSelection(
    view.someProp('createSelectionBetween', (create) => create(view, $pos, $end)) ??
      TextSelection.between($pos, $end),
  );
  return true;
}
