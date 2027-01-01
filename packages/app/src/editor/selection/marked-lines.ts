import type { ResolvedPos } from '@tiptap/pm/model';
import { AllSelection, type EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';

export function startsLine({ nodeBefore }: ResolvedPos): boolean {
  if (!nodeBefore) return true;
  return nodeBefore.type.name === 'hardBreak' || nodeBefore.text?.endsWith('\n') === true;
}

function inFrontOfTag($pos: ResolvedPos): ResolvedPos {
  const startsTag = $pos.parent.isInline && $pos.parentOffset === 0;
  return startsTag ? $pos.doc.resolve($pos.before()) : $pos;
}

export function letGoOfNextBlock({ selection, tr }: EditorState): Transaction | null {
  if (!(selection instanceof TextSelection) || selection.ranges.length > 1) return null;
  const $from = inFrontOfTag(selection.$from);
  const $to = inFrontOfTag(selection.$to);
  const shared = $from.sharedDepth($to.pos);
  if ($from.depth === shared || !startsLine($from) || $to.parentOffset > 0) return null;
  for (let depth = $to.depth - 1; depth > shared; depth--)
    tr.delete($to.start(depth), $to.before(depth + 1));
  tr.delete($from.after(shared + 1), $to.before(shared + 1));
  for (let depth = shared + 1; depth < $from.depth; depth++)
    tr.delete($from.after(depth + 1), $from.end(depth));
  return tr.setSelection(TextSelection.create(tr.doc, $from.pos, $from.end()));
}

export function marksWholeLines(state: EditorState): boolean {
  return state.selection instanceof AllSelection || letGoOfNextBlock(state) !== null;
}

export function withoutNextBlock(state: EditorState): EditorState {
  const lines = letGoOfNextBlock(state);
  if (!lines) return state;
  return Object.create(state, {
    doc: { value: lines.doc },
    selection: { value: lines.selection },
  });
}

export function inOneStep(page: EditorState, lines: EditorState, change: Transaction): Transaction {
  const whole = lines === page ? null : letGoOfNextBlock(page);
  if (!whole) return change;
  for (const step of change.steps) whole.step(step);
  return whole
    .setSelection(change.selection.getBookmark().resolve(whole.doc))
    .setStoredMarks(change.storedMarks);
}
