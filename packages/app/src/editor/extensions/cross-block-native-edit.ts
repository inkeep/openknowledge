import { Extension } from '@tiptap/core';
import { Plugin, type Selection, TextSelection } from '@tiptap/pm/state';
import { type HeldInput, replayIntoProseMirror } from '../rename-focus-held-input';

function staysInOneTextBlock(selection: Selection): boolean {
  return (
    selection.empty ||
    (selection instanceof TextSelection && selection.$from.sameParent(selection.$to))
  );
}

const BACKSPACE: HeldInput = {
  kind: 'key',
  key: 'Backspace',
  code: 'Backspace',
  shiftKey: false,
  altKey: false,
};

function editorInputFor({ inputType, data }: InputEvent): HeldInput | null {
  if (inputType.startsWith('delete')) return BACKSPACE;
  return inputType === 'insertText' && data ? { kind: 'text', text: data } : null;
}

export const CrossBlockNativeEdit = Extension.create({
  name: 'crossBlockNativeEdit',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            beforeinput: (view, event) => {
              if (!event.cancelable || staysInOneTextBlock(view.state.selection)) return false;
              const input = editorInputFor(event);
              if (input === null) return false;
              event.preventDefault();
              replayIntoProseMirror(view, [input]);
              return true;
            },
          },
        },
      }),
    ];
  },
});
