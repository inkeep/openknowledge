import { codeFenceInfo } from '@inkeep/openknowledge-core/markdown/code-fence';
import { Extension, InputRule, textblockTypeInputRule } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { isInTable } from '@tiptap/pm/tables';

const FINISHED_FENCE_LINE = /^(?:`{3,}|~{3,})([^\s`~]+)?\s$/;

export const CodeFenceInputRule = Extension.create({
  name: 'codeFenceInputRule',

  addInputRules() {
    const type = this.editor.schema.nodes.codeBlock;
    const attributes = ([, language]: RegExpMatchArray) => codeFenceInfo(language, null);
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
