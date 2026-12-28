import type { Element, ElementContent, Root } from 'hast';
import type { Plugin } from 'unified';
import { styleValue } from './style-value.ts';
import { textOf } from './text-of.ts';

const CODE_FONT = /(?:^|;)\s*font-family\s*:[^;]*\bmonospace\b/i;
const UNWRAPPED_LINES = /(?:^|;)\s*white-space\s*:\s*pre\s*(?:;|$)/i;

export const rehypeStripVscodeSpans: Plugin<[], Root> = () => {
  return (tree) => {
    const content = tree.children.filter((node) =>
      node.type === 'element' ? node.tagName !== 'meta' : node.type === 'text' && node.value.trim(),
    );
    const [box] = content;
    if (
      content.length === 1 &&
      box.type === 'element' &&
      (box.tagName === 'span' || box.tagName === 'div') &&
      styleValue(box, 'white-space') === 'pre' &&
      CODE_FONT.test(String(box.properties.style)) &&
      box.children.every(isColoredText) &&
      textOf(box).includes('\n')
    ) {
      box.tagName = 'pre';
    }
    walk(tree);
  };
};

function walk(node: Root | Element): void {
  node.children.forEach((child, index) => {
    if (child.type !== 'element') return;
    const lines = copiedCodeLines(child);
    if (lines) node.children[index] = codeBlock(lines);
    else walk(child);
  });
}

function copiedCodeLines(el: Element): string[] | null {
  const style = el.properties.style;
  if (el.tagName !== 'div' || typeof style !== 'string') return null;
  if (!CODE_FONT.test(style) || !UNWRAPPED_LINES.test(style)) return null;
  if (el.children.length < 2 || !el.children.every(isLine)) return null;
  return el.children.map(textOf);
}

function isLine(node: ElementContent): boolean {
  if (node.type !== 'element') return false;
  if (node.tagName === 'br') return true;
  return (
    node.tagName === 'div' &&
    node.properties.style === undefined &&
    node.children.every(isColoredText)
  );
}

function isColoredText(node: ElementContent): boolean {
  if (node.type !== 'element') return node.type === 'text';
  return node.tagName === 'span' && node.children.every(isColoredText);
}

function codeBlock(lines: string[]): Element {
  return {
    type: 'element',
    tagName: 'pre',
    properties: {},
    children: [
      {
        type: 'element',
        tagName: 'code',
        properties: {},
        children: [{ type: 'text', value: lines.join('\n') }],
      },
    ],
  };
}
