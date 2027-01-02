import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import { type EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import { isAloneOnPage, isSomebodyElseIn } from '../others-on-page';
import { isUserIntentOrigin } from './autonomous-fragment-edit';

function isCutOut(
  { doc, selection: { from, to } }: EditorState,
  mapping: Mapping,
  after: PmNode,
): boolean {
  if (mapping.mapResult(to).deletedAfter) return false;
  const words: number[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) words.push(Math.max(from, pos));
  });
  if (words.length > 0) return words.every((pos) => mapping.mapResult(pos).deletedAfter);
  return after.resolve(mapping.map(from, -1)).sameParent(after.resolve(mapping.map(to)));
}

export function mayHoldWordsOfOthers(state: EditorState, $to: ResolvedPos, depth: number): boolean {
  if (isAloneOnPage(state)) return false;
  return (
    $to.node(depth).childCount > 1 || isSomebodyElseIn(state, $to.before(depth), $to.after(depth))
  );
}

export function keepItemsBelowCut(
  transactions: readonly Transaction[],
  before: EditorState,
  after: EditorState,
): Transaction | null {
  const { selection } = before;
  if (selection.empty || !(selection instanceof TextSelection)) return null;
  if (!isUserIntentOrigin(transactions[0])) return null;
  const mapping = new Mapping(transactions.flatMap((tr) => tr.mapping.maps));
  if (!isCutOut(before, mapping, after.doc)) return null;
  const { $from, $to } = selection;
  const { tr } = after;
  const isKept = keepItemsBelow(tr, mapping, $from, $to, (depth) =>
    mayHoldWordsOfOthers(before, $to, depth),
  );
  return isKept && tr.docChanged ? tr.setStoredMarks(after.storedMarks) : null;
}

export function keepItemsBelow(
  tr: Transaction,
  cut: Mapping,
  $from: ResolvedPos,
  $to: ResolvedPos,
  mayHoldWords: (depth: number) => boolean,
): boolean {
  const stepsOfCut = tr.mapping.maps.length;
  for (let depth = $to.depth - 1; depth > $from.sharedDepth($to.pos); depth--) {
    const list = $to.node(depth);
    if (list.type.name !== 'list') continue;
    const isUntouched = !cut.mapResult($to.before(depth + 1)).deletedAfter;
    const count = isUntouched ? $to.index(depth) : $to.indexAfter(depth);
    const edge = isUntouched ? $to.before(depth + 1) : $to.after(depth + 1);
    const $gap = tr.doc.resolve(tr.mapping.slice(stepsOfCut).map(cut.map(edge)));
    const { parent, nodeBefore, nodeAfter } = $gap;
    if (count === list.childCount || parent.type !== list.type || !nodeBefore || !nodeAfter)
      continue;
    if (parent.attrs.ordered === list.attrs.ordered) continue;
    if (!isUntouched && mayHoldWords(depth + 1)) return false;
    const { ordered, start } = list.attrs;
    const attrs = ordered ? { ...list.attrs, start: start + count } : list.attrs;
    tr.split($gap.pos, 1, [{ type: list.type, attrs }]);
  }
  return true;
}
