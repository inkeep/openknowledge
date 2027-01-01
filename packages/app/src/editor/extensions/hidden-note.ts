import {
  combineTransactionSteps,
  Extension,
  findParentNodeClosestToPos,
  getChangedRanges,
} from '@tiptap/core';
import { type Mark, type Node as ProseMirrorNode, type ResolvedPos, Slice } from '@tiptap/pm/model';
import { type EditorState, Plugin, type Transaction } from '@tiptap/pm/state';
import { ReplaceAroundStep, ReplaceStep } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { ARRIVED_WHOLE_META, arrivedWhole } from '../suggestion-menu/suggestion-trigger';
import { isOwnUndoRedo, isUserIntentOrigin } from './autonomous-fragment-edit';
import { LEADING_OUT } from './link-end';
import { bringsSomebodyElsesChange } from './switched-on-marks';

function notesOf(node: ProseMirrorNode | null): Mark[] {
  return node?.marks.filter((mark) => mark.type.name === 'comment') ?? [];
}

function sharedNote(notes: readonly Mark[], node: ProseMirrorNode | null): Mark | undefined {
  return notes.find((note) => note.isInSet(notesOf(node)));
}

function isBreakOutsideNote(node: ProseMirrorNode | null): boolean {
  return node?.type.name === 'hardBreak' && notesOf(node).length === 0;
}

function notesBetween($from: ResolvedPos, $to: ResolvedPos): Mark[][] {
  const covered: Mark[][] = [];
  $from.doc.nodesBetween($from.pos, $to.pos, (node) => {
    if (node.type.name === 'commentBlock' || isBreakOutsideNote(node)) return false;
    const notes = notesOf(node);
    if (notes.length > 0 || (node.childCount === 0 && !node.isTextblock)) covered.push(notes);
    return notes.length === 0;
  });
  return covered;
}

function noteAcrossBreaks($from: ResolvedPos, $to: ResolvedPos): Mark | undefined {
  const { parent } = $from;
  if (parent !== $to.parent) return undefined;
  let first = $from.index();
  let end = $to.index();
  while (isBreakOutsideNote(parent.maybeChild(first - 1))) first -= 1;
  while (isBreakOutsideNote(parent.maybeChild(end))) end += 1;
  const [before] = notesOf(parent.maybeChild(first - 1));
  const [after] = notesOf(parent.maybeChild(end));
  return first < end && before && after ? (notesOf($to.nodeAfter)[0] ?? before) : undefined;
}

interface NoteAround {
  readonly note: Mark;
  readonly goesOnBehind: boolean;
  readonly isLeftInFront: boolean;
}

function noteAround($from: ResolvedPos, $to: ResolvedPos): NoteAround | undefined {
  if (!$from.parent.inlineContent) return undefined;
  const covered = notesBetween($from, $to);
  if (covered.some((notes) => notes.length === 0)) return undefined;
  const last = covered.at(-1) ?? ($from.pos === $to.pos ? notesOf($from.nodeBefore) : []);
  const behind =
    sharedNote(last, $to.nodeAfter) ?? noteAcrossBreaks(covered.length > 0 ? $to : $from, $to);
  if (behind) return { note: behind, goesOnBehind: true, isLeftInFront: false };
  const [first] = covered;
  if (!first) return undefined;
  const outer = notesOf($from.nodeBefore).find((mark) =>
    covered.every((notes) => mark.isInSet(notes)),
  );
  const note = outer ?? sharedNote(first, $from.nodeBefore) ?? last[0];
  return { note, goesOnBehind: false, isLeftInFront: endsBehind(note, $from) };
}

function endsBehind(note: Mark, { nodeBefore }: ResolvedPos): boolean {
  return note.isInSet(notesOf(nodeBefore));
}

function standsAt(note: Mark, $pos: ResolvedPos): boolean {
  return endsBehind(note, $pos) || note.isInSet(notesOf($pos.nodeAfter));
}

function switchesNotesOff(transaction: Transaction): boolean {
  return isOwnUndoRedo(transaction) || bringsSomebodyElsesChange(transaction);
}

export function switchedOnNote({ storedMarks }: EditorState): Mark | undefined {
  return storedMarks?.find((mark) => mark.type.name === 'comment');
}

function noteToWriteIn(state: EditorState): Mark | undefined {
  const { $from, $to, empty } = state.selection;
  const around = empty ? undefined : noteAround($from, $to);
  return switchedOnNote(state) ?? (around?.isLeftInFront ? around.note : undefined);
}

export function hiddenNoteAround($from: ResolvedPos, $to: ResolvedPos): Mark | undefined {
  return noteAround($from, $to)?.note;
}

function hide(tr: Transaction, from: number, to: number, note: Mark): void {
  tr.addMark(from, to, note);
  tr.doc.nodesBetween(from, to, ({ type }, pos) => {
    if (type.name === 'hardBreak') tr.removeMark(pos, pos + 1);
  });
}

export function isInHiddenNote(state: EditorState): boolean {
  const { $from, $to } = state.selection;
  return (switchedOnNote(state) ?? hiddenNoteAround($from, $to)) !== undefined;
}

function replacesContent(transaction: Transaction): boolean {
  return transaction.steps.some((step) => step instanceof ReplaceStep);
}

function unwrapNotesInNote(tr: Transaction, from: number, to: number): void {
  const { doc } = tr;
  const done = tr.steps.length;
  doc.nodesBetween(from, to, ({ type, nodeSize }, pos) => {
    const isNoteInNote =
      type.name === 'commentBlock' &&
      findParentNodeClosestToPos(doc.resolve(pos), (node) => node.type === type) !== undefined;
    if (isNoteInNote) {
      const later = tr.mapping.slice(done);
      const start = later.map(pos);
      const end = start + nodeSize;
      tr.step(new ReplaceAroundStep(start, end, start + 1, end - 1, Slice.empty, 0, true));
    }
    return !isNoteInNote;
  });
}

function withoutNotes(marks: readonly Mark[]): Mark[] {
  return marks.filter(({ type }) => type.name !== 'comment');
}

function leaveNote({ state, dispatch }: EditorView): void {
  const { storedMarks, tr } = state;
  if (storedMarks && switchedOnNote(state)) dispatch(tr.setStoredMarks(withoutNotes(storedMarks)));
}

function dropPictureOfNote({ target, dataTransfer }: DragEvent): void {
  if (!(target instanceof Element)) return;
  if (target.closest('[data-comment-mark], [data-comment-block]')) dataTransfer?.items.clear();
}

export const HiddenNote = Extension.create({
  name: 'hiddenNote',

  addProseMirrorPlugins() {
    const { editor } = this;
    let composedIn: Mark | undefined;
    return [
      new Plugin({
        view: ({ dom }) => {
          dom.addEventListener('dragstart', dropPictureOfNote, true);
          return { destroy: () => dom.removeEventListener('dragstart', dropPictureOfNote, true) };
        },
        props: {
          handleKeyDown(view, { key }) {
            if (LEADING_OUT.test(key)) leaveNote(view);
            return false;
          },
          handleDOMEvents: {
            compositionstart(view) {
              composedIn = noteToWriteIn(view.state);
              return false;
            },
            compositionend(view) {
              queueMicrotask(() => {
                const note = composedIn;
                composedIn = undefined;
                if (!note || view.isDestroyed || view.composing) return;
                const { selection, storedMarks, tr } = view.state;
                if (storedMarks || !selection.empty || !endsBehind(note, selection.$from)) return;
                view.dispatch(tr.setStoredMarks(note.addToSet(selection.$from.marks())));
              });
              return false;
            },
          },
        },
        appendTransaction(transactions, before, after) {
          const isChanged = transactions.some(({ docChanged }) => docChanged);
          if (!isChanged && !transactions.every(bringsSomebodyElsesChange)) return null;
          const { tr } = after;
          let writtenIn =
            isChanged && !transactions.some(switchesNotesOff) ? switchedOnNote(before) : undefined;
          let marksOfCut: readonly Mark[] | null = null;
          if (transactions.every(isUserIntentOrigin) && transactions.some(replacesContent)) {
            const isWhole = transactions.some(arrivedWhole);
            if (isWhole) tr.setMeta(ARRIVED_WHOLE_META, true);
            const { from: start, to: end } = before.selection;
            const edit = combineTransactionSteps(before.doc, [...transactions]);
            for (const { oldRange, newRange } of getChangedRanges(edit)) {
              const from = tr.mapping.map(newRange.from);
              const to = tr.mapping.map(newRange.to);
              const isAtCursor = oldRange.from <= end && start <= oldRange.to;
              const endsAtCursor = to === tr.selection.from;
              const own = composedIn ?? (endsAtCursor ? writtenIn : undefined);
              const $start = before.doc.resolve(oldRange.from);
              const $end = before.doc.resolve(oldRange.to);
              const around = noteAround($start, $end);
              const staysIn = isWhole || around?.goesOnBehind || around?.isLeftInFront;
              const note = (isAtCursor && own) || (staysIn ? around?.note : undefined);
              if (note) hide(tr, from, to, note);
              if (around?.isLeftInFront && endsAtCursor) writtenIn = around.note;
              if (around?.goesOnBehind && endsAtCursor && from === to && $start.sameParent($end))
                marksOfCut = $start.marksAcross($end);
              unwrapNotesInNote(tr, from, to);
            }
          }
          const { $from, empty } = tr.selection;
          const marks = after.storedMarks ?? $from.marks();
          const stored = switchedOnNote(after);
          if (writtenIn && empty && endsBehind(writtenIn, $from)) {
            if (!editor.view.composing) tr.setStoredMarks(writtenIn.addToSet(marks));
          } else if (stored && !standsAt(stored, $from)) {
            tr.setStoredMarks(withoutNotes(marks));
          } else if (marksOfCut && !editor.view.composing && !noteAround($from, $from)) {
            tr.ensureMarks(marksOfCut);
          }
          return tr.docChanged || tr.storedMarksSet ? tr : null;
        },
      }),
    ];
  },
});
