import { isolateHistory } from '@codemirror/commands';
import { insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import {
  ChangeSet,
  type ChangeSpec,
  EditorState,
  Prec,
  type StateCommand,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';

interface ContinuedMarker {
  readonly end: number;
  readonly marker: string;
}

const withoutBlanksOrTick = (text: string) =>
  text
    .replace(/^[ \t]+/, '')
    .replace(/^([-+*]) +/, '$1 ')
    .replace(/^([-+*] \[)[xX]/, '$1 ');

function compareTyped({ end, marker }: ContinuedMarker, { newDoc, newSelection }: Transaction) {
  const typed = withoutBlanksOrTick(newDoc.sliceString(end, newSelection.main.head));
  const expected = withoutBlanksOrTick(marker).replace(/ +$/, ' ');
  const repeats = [expected, expected.replace(/^\d+/, '1')];
  return {
    repeatsMarker: repeats.some((signs) => typed.startsWith(signs)),
    mayRepeatMarker: repeats.some((signs) => signs.startsWith(typed)),
  };
}

const leftEditor = StateEffect.define<void>();
const continuedMarker = StateField.define<ContinuedMarker | null>({
  create: () => null,
  update(last, tr) {
    if (tr.effects.some((effect) => effect.is(leftEditor))) return null;
    if (!tr.docChanged && !tr.selection) return last;
    if (tr.newSelection.ranges.length !== 1 || !tr.newSelection.main.empty) return null;
    const { head } = tr.newSelection.main;
    const event = tr.annotation(Transaction.userEvent);
    if (event === 'input') {
      const line = tr.newDoc.lineAt(head);
      const marker = /^[>\s]*((?:\d{1,9}[.)]|[-+*](?: {1,4}\[ \])?) +)$/.exec(line.text);
      return marker && head === line.to ? { end: head, marker: marker[1] } : null;
    }
    if (!last) return null;
    if (tr.annotation(Transaction.remote)) {
      const from = last.end - last.marker.length;
      if (tr.changes.touchesRange(from, tr.startState.selection.main.head)) return null;
      return { ...last, end: tr.changes.mapPos(last.end) };
    }
    if (event !== 'input.type' || tr.annotation(isolateHistory) || head < last.end) return null;
    return compareTyped(last, tr).mayRepeatMarker ? last : null;
  },
});

const replaceContinuedMarker = EditorState.transactionFilter.of((tr) => {
  const last = tr.startState.field(continuedMarker);
  if (!last || tr.annotation(Transaction.userEvent) !== 'input.type') return tr;
  if (!compareTyped(last, tr).repeatsMarker) return tr;
  return [
    tr,
    {
      sequential: true,
      changes: { from: last.end - last.marker.length, to: last.end },
      annotations: isolateHistory.of('after'),
    },
  ];
});

const endListWithParagraph = EditorState.transactionFilter.of((tr) => {
  if (tr.annotation(Transaction.userEvent) !== 'input') return tr;
  const gaps: ChangeSpec[] = [];
  tr.changes.iterChanges((from, to, at, end) => {
    if (from === to || at !== end) return;
    const line = tr.newDoc.lineAt(at);
    if (!line.from || /[^>\s]/.test(line.text)) return;
    const marker = tr.startState.sliceDoc(from, to).trimStart();
    const mark = syntaxTree(tr.startState).resolveInner(to - marker.length, 1);
    const item = mark.parent;
    if (mark.name !== 'ListMark' || !item?.prevSibling || item.nextSibling) return;
    const previous = tr.newDoc.lineAt(line.from - 1);
    const quote = line.text.trimEnd();
    const insert = /[^>\s]/.test(previous.text) ? `\n${quote}` : '';
    gaps.push({ from: line.from + quote.length, insert });
  });
  if (!gaps.length) return tr;
  const changes = ChangeSet.of(gaps, tr.newDoc.length);
  const selection = tr.newSelection.map(changes, 1);
  return [tr, { sequential: true, changes, selection, annotations: isolateHistory.of('full') }];
});

const NEXT_ITEM = /\n[>\s]*(?:[-+*]|\d{1,9}[.)]) +(\[ \] +)?$/;

const keepBoxWithWords = EditorState.transactionFilter.of((tr) => {
  if (tr.annotation(Transaction.userEvent) !== 'input') return tr;
  const { startState } = tr;
  const boxes: ChangeSpec[] = [];
  tr.changes.iterChanges((from, to, _at, end, inserted) => {
    const box = syntaxTree(startState).resolveInner(from, -1);
    const next = NEXT_ITEM.exec(inserted.toString());
    if (box.name !== 'TaskMarker' || box.to !== from || next === null) return;
    if (!/\S/.test(startState.sliceDoc(to, startState.doc.lineAt(to).to))) return;
    const tick = startState.sliceDoc(box.from + 1, box.to - 1);
    const openBox = next[1];
    if (tick !== ' ') {
      const above = tr.changes.mapPos(box.from + 1);
      boxes.push({ from: above, to: above + 1, insert: ' ' });
    }
    if (openBox === undefined) boxes.push({ from: end, insert: `[${tick}] ` });
    else if (tick !== ' ') {
      const beside = end - openBox.length + 1;
      boxes.push({ from: beside, to: beside + 1, insert: tick });
    }
  });
  if (!boxes.length) return tr;
  const changes = ChangeSet.of(boxes, tr.newDoc.length);
  return [tr, { sequential: true, changes, selection: tr.newSelection.map(changes, 1) }];
});

const leaveShortList = insertNewlineContinueMarkupCommand({ nonTightLists: false });

const leaveListAtItsEnd: StateCommand = ({ state, dispatch }) => {
  const listsEndHere = state.selection.ranges.every(({ head }) => {
    const innermost = syntaxTree(state).resolveInner(head, -1);
    let node: typeof innermost | null = innermost;
    while (node && node.name !== 'ListItem') node = node.parent;
    return !node?.parent || node.parent.to <= state.doc.lineAt(head).to;
  });
  return listsEndHere && leaveShortList({ state, dispatch });
};

export const leaveMarkdownList = [
  continuedMarker,
  EditorView.focusChangeEffect.of((_, focusing) => (focusing ? null : leftEditor.of())),
  replaceContinuedMarker,
  endListWithParagraph,
  keepBoxWithWords,
  Prec.highest(keymap.of([{ key: 'Enter', run: leaveListAtItsEnd }])),
];
