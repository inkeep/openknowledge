import { isolateHistory } from '@codemirror/commands';
import { insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import {
  ChangeSet,
  type ChangeSpec,
  EditorState,
  Prec,
  type StateCommand,
  Transaction,
} from '@codemirror/state';
import { keymap } from '@codemirror/view';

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
  endListWithParagraph,
  Prec.highest(keymap.of([{ key: 'Enter', run: leaveListAtItsEnd }])),
];
