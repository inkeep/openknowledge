import { Extension } from '@tiptap/core';
import type { Attrs, Node as PmNode } from '@tiptap/pm/model';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import { isUserIntentOrigin } from './autonomous-fragment-edit';
import { normalizeList } from './list-editing-helpers';
import { plainTextInsertion } from './plain-text-insertion';

function countsByPosition(list: PmNode): boolean {
  let next = Number(list.attrs.start);
  return list.children.every(
    ({ attrs }) => attrs.sourceOrdinal === null || attrs.sourceOrdinal === next++,
  );
}

function rejoin(tr: Transaction, before: PmNode, end: { a: number; b: number }) {
  const $old = before.resolve(end.a);
  const $new = tr.doc.resolve(end.b);
  const right = $new.nodeAfter;
  if (!right?.attrs.ordered || right !== $old.nodeAfter || !countsByPosition(right)) return;
  const left = $old.parent.maybeChild($old.index() - 2);
  if (
    !left?.attrs.ordered ||
    left.attrs.listMarkerDelimiter !== right.attrs.listMarkerDelimiter ||
    right.attrs.start !== left.attrs.start + left.childCount ||
    !countsByPosition(left)
  )
    return;
  const last = $new.nodeBefore;
  if (!last?.attrs.ordered || !countsByPosition(last)) return;
  let pos = end.b - last.nodeSize;
  if (last.attrs !== left.attrs) {
    if (tr.doc.resolve(pos).nodeBefore !== left) return;
    tr.join(end.b);
    tr.join(pos);
    pos -= left.nodeSize;
  } else {
    tr.join(end.b);
  }
  normalizeList(tr, pos);
}

export const ListNumbering = Extension.create({
  name: 'listNumbering',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, before, after) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          if (
            !transactions.every((tr) => isUserIntentOrigin(tr.getMeta('appendedTransaction') ?? tr))
          )
            return null;
          if (transactions.length === 1 && plainTextInsertion(transactions[0])) return null;

          const start = before.doc.content.findDiffStart(after.doc.content);
          const end = before.doc.content.findDiffEnd(after.doc.content);
          if (start === null || !end) return null;

          const steps = new Map<PmNode, { list: PmNode; index: number }>();
          const listsBySettings = new Map<Attrs, PmNode[]>();
          before.doc.nodesBetween(start, Math.max(start, end.a), (list) => {
            if (list.type.name !== 'list' || !list.attrs.ordered) return;
            listsBySettings.set(list.attrs, [...(listsBySettings.get(list.attrs) ?? []), list]);
            list.forEach((step, _offset, index) => {
              steps.set(step, { list, index });
            });
          });

          const { tr } = after;
          const parts = new Map<PmNode, { parent: PmNode | null; next: number; last: number }>();
          after.doc.nodesBetween(start, Math.max(start, end.b), (list, pos, parent) => {
            if (list.type.name !== 'list' || !list.attrs.ordered) return;
            const alike = listsBySettings.get(list.attrs) ?? [];
            const kept = list.children.flatMap((step) => steps.get(step) ?? []);
            const source =
              alike.length === 1
                ? alike[0]
                : kept.find((step) => !alike.length || alike.includes(step.list))?.list;
            if (!source || !countsByPosition(source)) return;
            const own = kept.filter((step) => step.list === source);
            const above = parts.get(source);
            const goesOn =
              above?.parent === parent && above.last < (own[0]?.index ?? source.childCount);
            const first = goesOn ? above.next : Number(list.attrs.start);
            parts.set(source, {
              parent,
              next: first + list.childCount,
              last: own.at(-1)?.index ?? above?.last ?? -1,
            });
            const moves = first !== list.attrs.start;
            if (moves) tr.setNodeAttribute(pos, 'start', first);
            if (moves || !countsByPosition(list)) normalizeList(tr, pos);
          });
          if (end.a > start && end.b >= start) rejoin(tr, before.doc, end);
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
});
