import { InputRule } from '@tiptap/core';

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
