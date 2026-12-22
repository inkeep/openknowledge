import { type Editor, Extension, getMarkType } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { matchesPrimaryModifier } from '@/lib/keyboard-shortcuts';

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
  return editor
    .chain()
    .focus()
    .command(({ tr, state }) => {
      const types = CLEARABLE_FORMAT_MARKS.map((name) => getMarkType(name, state.schema));
      if (tr.selection.empty) {
        const marks = tr.storedMarks ?? tr.selection.$head.marks();
        tr.setStoredMarks(marks.filter((mark) => !types.includes(mark.type)));
        return true;
      }
      for (const { $from, $to } of tr.selection.ranges) {
        for (const type of types) tr.removeMark($from.pos, $to.pos, type);
      }
      return true;
    })
    .run();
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

export const FormattingShortcuts = Extension.create({
  name: 'formattingShortcuts',

  onCreate() {
    watchKeyboardLayout();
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
          handleKeyDown: (_view, event) => isClearFormattingChord(event) && clearFormatting(editor),
        },
      }),
    ];
  },
});
