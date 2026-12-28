import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { holdsOnlyText, isBlank, textOf } from './text-of.ts';

const PLAIN_TEXT = 'text';
const LANGUAGE_NAME = /^[\w+#.-]+$/;
const LABEL_WRAPPERS: ReadonlySet<string> = new Set(['span']);

export const rehypeNameCodeBlocks: Plugin<[], Root> = () => {
  return (tree) => {
    visit(tree, { type: 'element', tagName: 'pre' }, (pre, index, parent) => {
      const code = pre.children.find(isCode);
      const language = code?.properties.dataCodeLanguage;
      if (!code || typeof language !== 'string' || !LANGUAGE_NAME.test(language)) return;
      if (index === undefined || !parent) return;

      if (language !== PLAIN_TEXT) code.properties.className = [`language-${language}`];
      const above = parent.children.slice(0, index).findLastIndex((node) => !isBlank(node));
      if (!isLabel(parent.children[above], language)) return SKIP;
      parent.children.splice(above, 1);
      return [SKIP, index];
    });
  };
};

function isCode(node: ElementContent): node is Element {
  return node.type === 'element' && node.tagName === 'code';
}

function isLabel(node: Root['children'][number] | undefined, language: string): boolean {
  return (
    node?.type === 'element' &&
    node.tagName === 'div' &&
    holdsOnlyText(node, LABEL_WRAPPERS) &&
    textOf(node).trim().toLowerCase() === language.toLowerCase()
  );
}
