import type { ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { visit } from 'unist-util-visit';

export const rehypeDropPicturesWithoutAddress: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, (parent) => {
      if (parent.type !== 'root' && parent.type !== 'element') return;
      const children = parent.children as ElementContent[];
      if (children.some(isPictureWithoutAddress)) {
        parent.children = children.filter((child) => !isPictureWithoutAddress(child));
      }
    });
  };
};

function isPictureWithoutAddress(node: ElementContent): boolean {
  if (node.type !== 'element' || node.tagName !== 'img') return false;
  const { src, srcSet, alt } = node.properties;
  return !src && !srcSet && !alt;
}
