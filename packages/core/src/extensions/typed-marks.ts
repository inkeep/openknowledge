import { type Editor, InputRule } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';

export function keepingSignsAroundBlanks(rule: InputRule): InputRule {
  return new InputRule({
    find: rule.find,
    undoable: rule.undoable,
    handler: (props) => {
      const textBetweenSigns = props.match.at(-1) ?? '';
      return /^\s|\s$/.test(textBetweenSigns) ? null : rule.handler(props);
    },
  });
}

export function startsWithWord(text: string | undefined): boolean {
  return text !== undefined && /^[\p{L}\p{N}]/u.test(text);
}

export function keepingUnderscoresInsideWords(editor: Editor): Plugin {
  return new Plugin({
    props: {
      handleTextInput({ composing, state }, from, to, typed) {
        if (composing || from !== to || !startsWithWord(typed)) return false;
        const wasJustFormattedByUnderscore = state.plugins.some(
          (plugin) => plugin.spec.isInputRules && plugin.getState(state)?.text === '_',
        );
        if (!wasJustFormattedByUnderscore || state.storedMarks?.length) return false;
        return editor
          .chain()
          .undoInputRule()
          .command(({ tr }) => {
            tr.insertText(typed).scrollIntoView();
            return true;
          })
          .run();
      },
    },
  });
}
