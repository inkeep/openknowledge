import { codeFenceInfo } from '@inkeep/openknowledge-core/markdown/code-fence';
import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';
import { Extension, InputRule, textblockTypeInputRule } from '@tiptap/core';
import { exitCode } from '@tiptap/pm/commands';
import { TextSelection } from '@tiptap/pm/state';
import { isInTable } from '@tiptap/pm/tables';
import { dispatchAsOwnUndoStep } from './undo-isolation';

const FINISHED_FENCE_LINE = /^(`{3,}|~{3,})([^\s`~]+)?\s$/;

export const CodeFenceInputRule = Extension.create({
  name: 'codeFenceInputRule',

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { state, view } = editor;
        const { empty, $from } = state.selection;
        if (!empty || $from.pos !== $from.end()) return false;
        if ($from.parent.type !== state.schema.nodes.codeBlock) return false;
        const code = $from.parent.textContent;
        const fence = /(?:^|\n) {0,3}(`{3,}|~{3,})[ \t]*$/.exec(code);
        const { fenceDelimiter, fenceLength, sourceStyle } = $from.parent.attrs;
        if (sourceStyle === 'indented') return false;
        if (!fence || fence[1][0] !== fenceDelimiter || fence[1].length < fenceLength) return false;
        const isInExample = createCodeFenceTracker();
        const otherFence = fenceDelimiter === '`' ? '~~~' : '```';
        for (const line of code.slice(0, fence.index).split('\n')) {
          if (!line.trimStart().startsWith(otherFence)) isInExample(line);
        }
        if (isInExample('')) return false;
        return exitCode(state, (tr) =>
          dispatchAsOwnUndoStep(view, tr.delete($from.pos - fence[0].length, $from.pos)),
        );
      },
    };
  },

  addInputRules() {
    const type = this.editor.schema.nodes.codeBlock;
    const attributes = ([, fence, language]: RegExpMatchArray) => ({
      ...codeFenceInfo(language, null),
      fenceDelimiter: fence[0],
      fenceLength: fence.length,
    });
    const { find, handler } = textblockTypeInputRule({
      find: FINISHED_FENCE_LINE,
      type,
      getAttributes: attributes,
    });
    return [
      new InputRule({
        find,
        handler: (props) => {
          const $end = props.state.doc.resolve(props.range.to);
          const textFollows = $end.pos < $end.end();
          if (textFollows || isInTable(props.state)) return null;
          const opensListItem = $end.node(-1).type.name === 'listItem' && $end.index(-1) === 0;
          if (!opensListItem) return handler(props);
          const { tr } = props.state;
          tr.delete(props.range.from, props.range.to);
          const behindFirstLine = tr.mapping.map($end.after());
          tr.insert(behindFirstLine, type.create(attributes(props.match)));
          tr.setSelection(TextSelection.create(tr.doc, behindFirstLine + 1));
        },
      }),
    ];
  },
});
