import type { Element, Root } from 'hast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

const ROW_GROUPS: ReadonlySet<string> = new Set(['tbody', 'tfoot', 'thead']);

export const rehypeHeadFirstRow: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, 'element', (el) => {
      if (el.tagName !== 'table') return;
      const [first, second] = rowsOf(el);
      if (!first || !second) return;
      for (const cell of first.children) {
        if (cell.type === 'element' && cell.tagName === 'td') cell.tagName = 'th';
      }
    });
  };
};

function rowsOf(parent: Element): Element[] {
  return parent.children.flatMap((child) => {
    if (child.type !== 'element') return [];
    if (child.tagName === 'tr') return [child];
    return ROW_GROUPS.has(child.tagName) ? rowsOf(child) : [];
  });
}
