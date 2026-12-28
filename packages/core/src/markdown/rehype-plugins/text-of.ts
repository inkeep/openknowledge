import type { Element, ElementContent, Root } from 'hast';

export function textOf(node: ElementContent): string {
  if (node.type === 'element') return node.children.map(textOf).join('');
  return node.type === 'text' ? node.value : '';
}

export function isBlank(node: Root['children'][number]): boolean {
  return node.type === 'comment' || (node.type === 'text' && node.value.trim() === '');
}

export function holdsOnlyText(el: Element, wrappers: ReadonlySet<string>): boolean {
  return el.children.every((child) => {
    if (child.type !== 'element') return child.type === 'text' || child.type === 'comment';
    const isWrapper = wrappers.has(child.tagName) || (child.tagName === 'a' && !isLink(child));
    return isWrapper && holdsOnlyText(child, wrappers);
  });
}

export function isLink(el: Element): boolean {
  return el.tagName === 'a' && el.properties.href !== undefined;
}
