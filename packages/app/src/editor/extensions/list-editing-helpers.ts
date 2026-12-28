import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import type { Transaction } from '@tiptap/pm/state';

export function listItemIntersectsSelection(
  selection: { from: number; to: number },
  itemPos: number,
  itemSize: number,
): boolean {
  return selection.from < itemPos + itemSize - 1 && selection.to > itemPos + 1;
}

export function normalizeList(tr: Transaction, pos: number): void {
  const list = tr.doc.nodeAt(pos);
  if (list?.type.name !== 'list' || !list.attrs.ordered) return;
  list.forEach((item, offset) => {
    if (item.attrs.sourceOrdinal !== null)
      tr.setNodeAttribute(pos + 1 + offset, 'sourceOrdinal', null);
  });
}

export function normalizeListNode(list: PmNode): PmNode {
  if (!list.attrs.ordered) return list;
  return list.copy(
    Fragment.from(
      list.children.map((item) =>
        item.attrs.sourceOrdinal === null
          ? item
          : item.type.create({ ...item.attrs, sourceOrdinal: null }, item.content, item.marks),
      ),
    ),
  );
}
