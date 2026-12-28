import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';

export const rehypeEndCodeLinesOnce: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, 'element', (pre) => {
      if (pre.tagName !== 'pre') return;
      visit(pre, 'element', ({ children }) => {
        if (!children.every(isLine) || !children.some(endsWithBreak)) return;
        for (const line of children) {
          line.tagName = 'span';
          if (!endsWithBreak(line)) line.children.push({ type: 'text', value: '\n' });
        }
      });
      return SKIP;
    });
  };
};

function isLine(child: ElementContent): child is Element {
  return child.type === 'element' && child.tagName === 'div';
}

function endsWithBreak(line: Element): boolean {
  const last = line.children.at(-1);
  return last?.type === 'element' && last.tagName === 'br';
}
