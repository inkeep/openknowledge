import type { Attrs } from '@tiptap/pm/model';
import { NodeSelection, type Transaction } from '@tiptap/pm/state';

export function setNodeAttrsKeepingSelection(
  tr: Transaction,
  pos: number,
  attrs: Attrs,
): Transaction {
  const { selection } = tr;
  const isSelected = selection instanceof NodeSelection && selection.from === pos;
  tr.setNodeMarkup(pos, null, attrs);
  return isSelected ? tr.setSelection(NodeSelection.create(tr.doc, pos)) : tr;
}
