import type { ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

export const rehypeStripCodeControls: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, { type: 'element', tagName: 'pre' }, (pre) => {
      if (pre.children.some((child) => child.type === 'element' && child.tagName === 'code')) {
        pre.children = pre.children.filter((child) => !isControl(child));
      }
    });
  };
};

function isControl(child: ElementContent): boolean {
  if (child.type !== 'element' || child.tagName === 'code') return false;
  if (child.tagName === 'button') return true;
  const { role, className } = child.properties;
  return role === 'toolbar' || (Array.isArray(className) && className.includes('code-toolbar'));
}
