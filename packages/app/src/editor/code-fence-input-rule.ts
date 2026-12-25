import { codeFenceInfo } from '@inkeep/openknowledge-core/markdown/code-fence';
import { Extension, InputRule, textblockTypeInputRule } from '@tiptap/core';
import { isInTable } from '@tiptap/pm/tables';

const FINISHED_FENCE_LINE = /^(?:`{3,}|~{3,})([^\s`~]+)?\s$/;

export const CodeFenceInputRule = Extension.create({
  name: 'codeFenceInputRule',

  addInputRules() {
    const { find, handler } = textblockTypeInputRule({
      find: FINISHED_FENCE_LINE,
      type: this.editor.schema.nodes.codeBlock,
      getAttributes: ([, language]) => codeFenceInfo(language, null),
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
