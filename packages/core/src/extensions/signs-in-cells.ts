import { InputRule, type Node } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { cellAround } from '@tiptap/pm/tables';

function beginsLineInFile($cell: ResolvedPos): boolean {
  return $cell.index() === 0 && $cell.node(-1).attrs.sourceOuterPipes?.leading === false;
}

export function keepingSignsInCells<Options, Storage>(
  block: Node<Options, Storage>,
): Node<Options, Storage> {
  return block.extend({
    addInputRules() {
      return (this.parent?.() ?? []).map(
        (rule) =>
          new InputRule({
            ...rule,
            handler: (typed) => {
              const $cell = cellAround(typed.state.doc.resolve(typed.range.from));
              return $cell && !beginsLineInFile($cell) ? null : rule.handler(typed);
            },
          }),
      );
    },
  });
}
