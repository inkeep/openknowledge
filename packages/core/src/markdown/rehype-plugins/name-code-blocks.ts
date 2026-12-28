import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { SKIP, visit } from 'unist-util-visit';
import { holdsOnlyText, isBlank, textOf } from './text-of.ts';

const PLAIN_TEXT = 'text';
const LANGUAGE_NAME = /^[\w+#.-]+$/;
const LABEL_WRAPPERS: ReadonlySet<string> = new Set(['span']);

export const rehypeNameCodeBlocks: Plugin<[], Root> = () => {
  return (tree) => {
    const labels = new Set<Root['children'][number]>();
    visit(tree, { type: 'element', tagName: 'pre' }, (pre, index, parent) => {
      const code = pre.children.find(isCode);
      const language = code?.properties.dataCodeLanguage;
      if (!code || typeof language !== 'string' || !LANGUAGE_NAME.test(language)) return;
      if (index === undefined || !parent) return;

      if (language !== PLAIN_TEXT) code.properties.className = [`language-${language}`];
      let above = index - 1;
      while (above >= 0 && isBlank(parent.children[above])) above--;
      const node = parent.children[above];
      if (isLabel(node, language)) labels.add(node);
      return SKIP;
    });
    if (labels.size === 0) return;
    visit(tree, (parent) => {
      if (parent.type !== 'root' && parent.type !== 'element') return;
      const children = parent.children as ElementContent[];
      parent.children = children.filter((child) => !labels.has(child));
    });
  };
};

function isCode(node: ElementContent): node is Element {
  return node.type === 'element' && node.tagName === 'code';
}

function isLabel(node: Root['children'][number] | undefined, language: string): node is Element {
  return (
    node?.type === 'element' &&
    node.tagName === 'div' &&
    holdsOnlyText(node, LABEL_WRAPPERS) &&
    textOf(node).trim().toLowerCase() === language.toLowerCase()
  );
}
