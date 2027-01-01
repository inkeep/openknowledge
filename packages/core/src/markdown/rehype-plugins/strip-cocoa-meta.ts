import type { Element, ElementContent, Root, RootContent } from 'hast';
import type { Plugin } from 'unified';

const CONVERTED_SPACE = 'Apple-converted-space';
const APPLE_CLASSES = new Set(['Apple-tab-span', CONVERTED_SPACE, 'Apple-style-span']);

export const rehypeStripCocoaMeta: Plugin<[], Root> = () => {
  return (tree) => {
    walk(tree);
  };
};

function walk(node: Root | Element): void {
  if (!('children' in node) || !Array.isArray(node.children)) return;

  for (const child of node.children) {
    if ((child as Element).type === 'element') walk(child as Element);
  }

  node.children = node.children.flatMap((c, index, siblings): ElementContent[] => {
    if ((c as Element).type !== 'element') return [c as ElementContent];
    const el = c as Element;
    if (isCocoaMetaGenerator(el)) return [];
    if (isAppleSpan(el)) {
      const isBesideBlank =
        /\s$/.test(textOf(siblings[index - 1])) || /^\s/.test(textOf(siblings[index + 1]));
      const standsAlone = isOneConvertedSpace(el) && !isBesideBlank;
      return standsAlone ? [{ type: 'text', value: ' ' }] : el.children;
    }
    return [el];
  });
}

function isCocoaMetaGenerator(el: Element): boolean {
  if (el.tagName !== 'meta') return false;
  const name = el.properties?.name;
  const content = el.properties?.content;
  return name === 'Generator' && typeof content === 'string' && /Cocoa/i.test(content);
}

const textOf = (node: RootContent | undefined): string => (node?.type === 'text' ? node.value : '');

function isOneConvertedSpace({ properties: { className }, children }: Element): boolean {
  if (!Array.isArray(className) || !className.includes(CONVERTED_SPACE)) return false;
  const [space, ...others] = children;
  return others.length === 0 && space?.type === 'text' && space.value === '\u00a0';
}

function isAppleSpan(el: Element): boolean {
  if (el.tagName !== 'span') return false;
  const className = el.properties?.className;
  if (!Array.isArray(className)) return false;
  return className.length > 0 && className.every((c) => APPLE_CLASSES.has(String(c)));
}
