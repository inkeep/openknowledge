import { type Editor, Extension, getMarkType } from '@tiptap/core';
import { Plugin, Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { matchesPrimaryModifier } from '@/lib/keyboard-shortcuts';
import { dispatchAsOwnUndoStep, runAsOwnUndoStep, undoManagerOf } from '../undo-isolation';

const CLEARABLE_FORMAT_MARKS = [
  'strong',
  'emphasis',
  'underline',
  'strike',
  'code',
  'highlight',
] as const;

export type ClearableFormatMark = (typeof CLEARABLE_FORMAT_MARKS)[number];

export function clearFormatting(editor: Editor): boolean {
  const { tr, schema, selection, storedMarks } = editor.state;
  const types = CLEARABLE_FORMAT_MARKS.map((name) => getMarkType(name, schema));
  if (selection.empty) {
    const marks = storedMarks ?? selection.$head.marks();
    tr.setStoredMarks(marks.filter((mark) => !types.includes(mark.type)));
  } else {
    for (const { $from, $to } of selection.ranges) {
      for (const type of types) tr.removeMark($from.pos, $to.pos, type);
    }
  }
  dispatchAsOwnUndoStep(editor.view, tr);
  return editor.commands.focus();
}

interface KeyboardLayoutSource {
  getLayoutMap(): Promise<ReadonlyMap<string, string>>;
}

// precedent #project-scope-as-one-unit app-wide: the keyboard layout belongs to the computer, not to a brain
let backslashKeyCodes: ReadonlySet<string> = new Set(['Backslash']);
// precedent #project-scope-as-one-unit app-wide: one keyboard layout listener per page
let watchingKeyboardLayout = false;

function learnBackslashKeyCodes(): void {
  const keyboard = (navigator as Navigator & { keyboard?: KeyboardLayoutSource }).keyboard;
  keyboard?.getLayoutMap().then(
    (layout) => {
      backslashKeyCodes = new Set(
        [...layout].filter(([, key]) => key === '\\').map(([code]) => code),
      );
    },
    () => undefined,
  );
}

function watchKeyboardLayout(): void {
  if (watchingKeyboardLayout) return;
  watchingKeyboardLayout = true;
  learnBackslashKeyCodes();
  window.addEventListener('focus', learnBackslashKeyCodes);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Alt') learnBackslashKeyCodes();
  });
}

function isClearFormattingChord(event: KeyboardEvent): boolean {
  if (!matchesPrimaryModifier(event) || !event.altKey || event.shiftKey) return false;
  if (backslashKeyCodes.has(event.code)) return true;
  return event.key === '\\' && !event.getModifierState('AltGraph');
}

function giveShortcutItsOwnUndoStep(view: EditorView, event: KeyboardEvent): false {
  if (event.key === 'Tab' || (matchesPrimaryModifier(event) && event.key.length === 1)) {
    const undoManager = undoManagerOf(view.state);
    undoManager?.stopCapturing();
    queueMicrotask(() => undoManager?.stopCapturing());
  }
  return false;
}

export const FormattingShortcuts = Extension.create({
  name: 'formattingShortcuts',

  onCreate() {
    watchKeyboardLayout();
  },

  dispatchTransaction({ transaction, next }) {
    if (!transaction.docChanged || transaction.isGeneric) return next(transaction);
    const { state } = this.editor;
    const rules = state.plugins.find(
      (plugin) => plugin.spec.isInputRules && transaction.getMeta(plugin),
    );
    const manager = undoManagerOf(state);
    if (!rules || !manager) return next(transaction);
    const rule: { text?: string; from: number; to: number } = transaction.getMeta(rules);
    if (rule.text === undefined || rule.text.length > 1) return next(transaction);
    if (!rule.text || rule.text === '\n') {
      return runAsOwnUndoStep(manager, () => next(transaction));
    }

    const typed = state.tr.insertText(rule.text, rule.from, rule.to);
    if (!state.applyTransaction(typed).state.doc.eq(typed.doc)) return next(transaction);

    next(typed);
    const tr = this.editor.state.tr;
    for (const step of transaction.steps.slice(typed.steps.length)) tr.step(step);
    tr.setSelection(Selection.fromJSON(tr.doc, transaction.selection.toJSON()));
    tr.setStoredMarks(transaction.storedMarks);
    if (transaction.scrolledIntoView) tr.scrollIntoView();
    for (const plugin of state.plugins) tr.setMeta(plugin, transaction.getMeta(plugin));
    runAsOwnUndoStep(manager, () => next(tr));
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-x': () => this.editor.commands.toggleStrike(),
    };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        props: {
          handleDOMEvents: { keydown: giveShortcutItsOwnUndoStep },
          handleKeyDown: (_view, event) => isClearFormattingChord(event) && clearFormatting(editor),
        },
      }),
    ];
  },
});
