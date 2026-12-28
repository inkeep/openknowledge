import { codeFenceInfo } from '@inkeep/openknowledge-core/markdown/code-fence';
import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';
import { Extension, InputRule, textblockTypeInputRule } from '@tiptap/core';
import { exitCode } from '@tiptap/pm/commands';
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
    const { find, handler } = textblockTypeInputRule({
      find: FINISHED_FENCE_LINE,
      type: this.editor.schema.nodes.codeBlock,
      getAttributes: ([, fence, language]) => ({
        ...codeFenceInfo(language, null),
        fenceDelimiter: fence[0],
        fenceLength: fence.length,
      }),
    });
    return [
      new InputRule({
        find,
        handler: (props) => {
          const $end = props.state.doc.resolve(props.range.to);
          const textFollows = $end.pos < $end.end();
          return textFollows || isInTable(props.state) ? null : handler(props);
        },
      }),
    ];
  },
});
