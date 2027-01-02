import { Extension } from '@tiptap/core';
import type { Attrs, Node as PmNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, type Transaction } from '@tiptap/pm/state';
import { isAloneOnPage } from '../others-on-page';
import { isUserIntentOrigin } from './autonomous-fragment-edit';
import { keepItemsBelowCut } from './items-below-a-cut.ts';
import { normalizeList } from './list-editing-helpers';
import { plainTextInsertion } from './plain-text-insertion';

function countsByPosition(list: PmNode): boolean {
  let next = Number(list.attrs.start);
  return list.children.every(
    ({ attrs }) => attrs.sourceOrdinal === null || attrs.sourceOrdinal === next++,
  );
}

function isNumbered(node: PmNode | undefined): boolean {
  return node?.type.name === 'list' && Boolean(node.attrs.ordered);
}

function partsThatGoOn(children: readonly PmNode[]): ReadonlyMap<Attrs, Attrs> {
  const parts = new Map<Attrs, Attrs>();
  for (const [i, list] of children.entries()) {
    const above = [children[i - 1], children[i - 2]].find(isNumbered);
    if (
      above &&
      isNumbered(list) &&
      above.attrs.listMarkerDelimiter === list.attrs.listMarkerDelimiter &&
      list.attrs.start === above.attrs.start + above.childCount &&
      countsByPosition(above) &&
      countsByPosition(list)
    )
      parts.set(list.attrs, above.attrs);
  }
  return parts;
}

interface Run {
  readonly parts: { readonly pos: number; readonly list: PmNode; readonly isNew: boolean }[];
  last: Attrs;
  isEdited: boolean;
}

function runsOfParts(tr: Transaction, before: PmNode, after: PmNode, home: number): Run[] {
  const old = before.resolve(home).parent.children;
  const goesOnFrom = partsThatGoOn(old);
  if (goesOnFrom.size === 0) return [];
  const above = new Map(old.map(({ attrs }, i) => [attrs, old[i - 1]?.attrs]));
  const { children } = after.resolve(home).parent;
  const runs: Run[] = [];
  let run: Run | undefined;
  let pos = home;
  for (const [i, list] of tr.doc.resolve(home).parent.children.entries()) {
    const { attrs } = children[i];
    const isBetween = !above.has(attrs);
    const isEdited = !old.includes(children[i]);
    const isNew =
      isBetween && isNumbered(list) && !old.some((was) => was.children.includes(list.child(0)));
    const part = { pos, list, isNew };
    pos += list.nodeSize;
    if (!isNumbered(list) || !countsByPosition(list)) {
      run = undefined;
    } else if (run && run.last === goesOnFrom.get(isBetween ? children[i + 1]?.attrs : attrs)) {
      run.isEdited ||= isEdited || above.get(attrs) !== children[i - 1].attrs;
      run.parts.push(part);
      if (!isBetween) run.last = attrs;
    } else {
      run = { parts: [part], last: attrs, isEdited };
      runs.push(run);
    }
  }
  return runs;
}

function rejoin(tr: Transaction, before: PmNode, after: EditorState, home: number) {
  const isAlone = isAloneOnPage(after);
  for (const { parts, isEdited } of runsOfParts(tr, before, after.doc, home).reverse()) {
    const { start, listMarkerDelimiter } = parts[0].list.attrs;
    let next: number = start;
    for (const { pos, list } of parts) {
      if (list.attrs.listMarkerDelimiter !== listMarkerDelimiter)
        tr.setNodeAttribute(pos, 'listMarkerDelimiter', listMarkerDelimiter);
      if (list.attrs.start !== next) {
        tr.setNodeAttribute(pos, 'start', next);
        normalizeList(tr, pos);
      }
      next += list.childCount;
    }
    for (let i = parts.length - 1; i > 0; i--) {
      if (!parts[i].isNew && !(isAlone && isEdited)) continue;
      tr.join(parts[i].pos);
      normalizeList(tr, parts[i - 1].pos);
    }
  }
}

export const ListNumbering = Extension.create({
  name: 'listNumbering',
  addProseMirrorPlugins() {
    return [
      new Plugin({ appendTransaction: keepItemsBelowCut }),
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
          const homes = new Set([after.doc.resolve(start).start()]);
          const parts = new Map<PmNode, { parent: PmNode | null; next: number; last: number }>();
          after.doc.nodesBetween(start, Math.max(start, end.b), (list, pos, parent) => {
            if (list.type.name !== 'list' || !list.attrs.ordered) return;
            const home = after.doc.resolve(pos).start();
            if (home <= start) homes.add(home);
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
          for (const home of [...homes].sort((a, b) => b - a)) rejoin(tr, before.doc, after, home);
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
});
