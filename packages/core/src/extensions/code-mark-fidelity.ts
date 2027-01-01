/** Schema widening per precedent #schema-is-add-only (add-only forever — widening is allowed, narrowing is not). */

import { getMarkRange, InputRule } from '@tiptap/core';
import Code from '@tiptap/extension-code';
import type { Mark, Node as PmNode } from '@tiptap/pm/model';

const WEB_OR_MAIL_ADDRESS = /^(?:https?:\/\/|mailto:)/i;
const ADDED_IN_FRONT_OF_AN_ADDRESS = ['', 'http://', 'mailto:'];

function readsAsItsAddress(doc: PmNode, pos: number, { type, attrs }: Mark): boolean {
  const link = getMarkRange(doc.resolve(pos), type, attrs);
  if (!link || attrs.title || !WEB_OR_MAIL_ADDRESS.test(attrs.href)) return false;
  const words = doc.textBetween(link.from, link.to, ' ', ' ');
  return ADDED_IN_FRONT_OF_AN_ADDRESS.some((added) => added + words === attrs.href);
}

export const CodeMarkFidelity = Code.extend({
  excludes: '',

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceFenceChar: { default: '`' },
      sourceFenceLength: { default: 1 },
      sourcePadded: { default: false, rendered: false },
    };
  },

  addInputRules() {
    return (this.parent?.() ?? []).map(
      (rule) =>
        new InputRule({
          ...rule,
          handler: (typed) => {
            const { doc, tr } = typed.state;
            const { from, to } = typed.range;
            doc.nodesBetween(from, to, ({ marks, nodeSize }, pos) => {
              const link = marks.find(({ type }) => type.name === 'link');
              if (link && readsAsItsAddress(doc, pos, link)) {
                tr.removeMark(Math.max(from, pos), Math.min(to, pos + nodeSize), link);
              }
            });
            return rule.handler(typed);
          },
        }),
    );
  },
});
