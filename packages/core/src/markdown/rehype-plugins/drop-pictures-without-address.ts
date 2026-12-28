import type { Element, Root } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';

export const rehypeDropPicturesWithoutAddress: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, { type: 'element', tagName: 'img' }, (picture, index, parent) => {
      if (index === undefined || !parent || !isWithoutAddress(picture)) return;
      parent.children.splice(index, 1);
      return [SKIP, index];
    });
  };
};

function isWithoutAddress({ properties }: Element): boolean {
  return !properties.src && !properties.srcSet && !properties.alt;
}
