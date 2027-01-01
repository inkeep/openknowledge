import {
  detectFmRegion,
  FORM_WRITE_ORIGIN,
  type FrontmatterEdit,
  frontmatterEditOf,
  takeBackFrontmatterEdit,
} from '@inkeep/openknowledge-core/bridge';
import { type CommandProps, type Editor, Extension } from '@tiptap/core';
import { type EditorState, Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import { flushSync } from 'react-dom';
import type { UndoManager } from 'yjs';
import { giveKeyboardToPage } from '@/components/editor-destination-focus';
import { isEditableKeyboardTarget } from '@/components/file-tree-path-helpers';
import { historyShortcutDirection } from '@/lib/file-op-shortcut';
import { newestWaitingBatch, takeBackWaitingBatch } from './image-upload/index.ts';
import { movesBlocks, rememberMovedBlocks, takeBackMove } from './move-history.ts';

type HistoryDirection = 'undo' | 'redo';

const PROPERTY_EDIT = 'property-edit';

const DIRECTION_BY_INPUT_TYPE: Partial<Record<string, HistoryDirection>> = {
  historyUndo: 'undo',
  historyRedo: 'redo',
};

function historyOf(state: EditorState): UndoManager {
  return yUndoPluginKey.getState(state).undoManager;
}

function stepsOf(history: UndoManager, direction: HistoryDirection) {
  return direction === 'undo' ? history.undoStack : history.redoStack;
}

const OPPOSITE = { undo: 'redo', redo: 'undo' } as const satisfies Record<
  HistoryDirection,
  HistoryDirection
>;

interface HeldEdit {
  readonly step: UndoManager['undoStack'][number];
  readonly edit: FrontmatterEdit;
  readonly direction: HistoryDirection;
  readonly place: number;
}

const heldEdits = new WeakMap<UndoManager, readonly HeldEdit[]>();

function trackPageEdits(view: EditorView): void {
  const history = historyOf(view.state);
  const source = history.doc.getText('source');
  if (history.scope.includes(source)) return;
  const noteMoves = rememberMovedBlocks(view, history);
  let propertyEdit: FrontmatterEdit | undefined;
  const captures = history.captureTransaction;
  history.captureTransaction = (transaction) => {
    noteMoves(transaction);
    propertyEdit = frontmatterEditOf(transaction);
    if (propertyEdit !== undefined) history.stopCapturing();
    return captures(transaction);
  };
  history.on('stack-item-added', ({ stackItem }) => {
    if (propertyEdit === undefined) return;
    stackItem.meta.set(PROPERTY_EDIT, propertyEdit);
    history.stopCapturing();
  });
  history.on('stack-cleared', ({ undoStackCleared }) => {
    if (undoStackCleared) heldEdits.delete(history);
  });
  history.addToScope(source);
  history.addTrackedOrigin(FORM_WRITE_ORIGIN);
}

interface PageHistoryOptions {
  readonly holdUntilServerHasEdits: (resume: (mayWrite: boolean) => void) => boolean;
}

function takeBack(history: UndoManager, { step, edit, direction }: HeldEdit): boolean {
  const reversals = stepsOf(history, OPPOSITE[direction]);
  const travelling = direction === 'undo' ? 'undoing' : 'redoing';
  const count = reversals.length;
  history[travelling] = true;
  try {
    if (!takeBackFrontmatterEdit(history.doc.getText('source'), edit, history)) return false;
  } finally {
    history[travelling] = false;
  }
  const made = reversals.splice(count);
  const at = reversals.indexOf(step);
  if (at !== -1) reversals.splice(at, 1, ...made);
  return true;
}

function settleHeldEdits(history: UndoManager, mayWrite: boolean): void {
  const held = [...(heldEdits.get(history) ?? [])];
  heldEdits.delete(history);
  while (mayWrite && held.length > 0 && takeBack(history, held[0])) held.shift();
  for (const { step, direction, place } of held.reverse()) {
    const reversals = stepsOf(history, OPPOSITE[direction]);
    const at = reversals.indexOf(step);
    if (at !== -1) reversals.splice(at, 1);
    stepsOf(history, direction).splice(place, 0, step);
  }
}

function settleUnlessHeld(
  history: UndoManager,
  { holdUntilServerHasEdits }: PageHistoryOptions,
): void {
  if (!heldEdits.get(history)?.length) return;
  const settle = (mayWrite: boolean) => settleHeldEdits(history, mayWrite);
  const { fenced } = detectFmRegion(history.doc.getText('source').toString());
  if (fenced !== '' || !holdUntilServerHasEdits(settle)) settle(true);
}

function travel(
  state: EditorState,
  history: UndoManager,
  direction: HistoryDirection,
  options: PageHistoryOptions,
  oldest = 0,
): boolean {
  const steps = stepsOf(history, direction);
  if (steps.length <= oldest) return false;
  const step = steps.at(-1);
  const edit: FrontmatterEdit | undefined = step?.meta.get(PROPERTY_EDIT);
  if (step !== undefined && edit !== undefined) {
    steps.pop();
    stepsOf(history, OPPOSITE[direction]).push(step);
    const held = heldEdits.get(history) ?? [];
    const others = held.filter((earlier) => earlier.step !== step);
    if (others.length === held.length) others.push({ step, edit, direction, place: steps.length });
    heldEdits.set(history, others);
    settleUnlessHeld(history, options);
    return true;
  }
  const boundary = steps.findLastIndex(
    (earlier) => earlier !== step && (earlier.meta.has(PROPERTY_EDIT) || movesBlocks(earlier)),
  );
  const earlier = steps.splice(0, Math.max(oldest, boundary + 1));
  let stepped = false;
  try {
    stepped =
      (step !== undefined && takeBackMove(state, history, direction, step)) ||
      history[direction]() !== null;
  } finally {
    steps.unshift(...earlier);
  }
  return stepped || travel(state, history, direction, options, oldest);
}

const travelCommand =
  (direction: HistoryDirection, options: PageHistoryOptions) =>
  () =>
  ({ tr, state, view, dispatch }: CommandProps): boolean => {
    tr.setMeta('preventDispatch', true);
    const history = historyOf(state);
    if (dispatch) settleUnlessHeld(history, options);
    const waiting = direction === 'undo' ? newestWaitingBatch(state) : undefined;
    if (!waiting && stepsOf(history, direction).length === 0) return false;
    if (dispatch && !travel(state, history, direction, options, waiting?.place) && waiting)
      takeBackWaitingBatch(view, waiting.batch);
    return true;
  };

export const PageHistory = Extension.create<PageHistoryOptions>({
  name: 'pageHistory',

  addOptions() {
    return { holdUntilServerHasEdits: () => false };
  },

  addCommands() {
    return {
      undo: travelCommand('undo', this.options),
      redo: travelCommand('redo', this.options),
    };
  },

  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        view(view) {
          trackPageEdits(view);
          return {};
        },
        props: {
          handleDOMEvents: {
            beforeinput(view, event) {
              const direction = DIRECTION_BY_INPUT_TYPE[event.inputType];
              if (direction === undefined || event.target !== view.dom) return false;
              event.preventDefault();
              if (view.editable) editor.commands[direction]();
              return true;
            },
          },
        },
      }),
    ];
  },
});

function hasOwnHistory(target: EventTarget | null): boolean {
  const declinesUndo = target instanceof Element && target.hasAttribute('data-ok-declines-undo');
  return isEditableKeyboardTarget(target) && !declinesUndo;
}

export function listenForPageHistory(page: HTMLElement, editor: Editor): () => void {
  const listening = new AbortController();
  const { signal } = listening;
  const take = (event: Event, direction: HistoryDirection | null | undefined) => {
    if (!direction || event.defaultPrevented) return;
    if (hasOwnHistory(event.composedPath()[0] ?? null)) return;
    event.preventDefault();
    flushSync(() => editor.commands[direction]());
    if (document.activeElement === document.body) giveKeyboardToPage(page);
  };
  page.addEventListener('keydown', (key) => take(key, historyShortcutDirection(key)), { signal });
  page.addEventListener(
    'beforeinput',
    (input) => take(input, DIRECTION_BY_INPUT_TYPE[input.inputType]),
    { signal },
  );
  return () => listening.abort();
}
