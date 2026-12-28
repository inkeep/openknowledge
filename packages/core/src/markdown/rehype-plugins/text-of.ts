import type { Element, ElementContent, Root, RootContent } from 'hast';

export const BLOCK =
  /^(?:address|article|aside|blockquote|center|d[dlt]|details|div|fieldset|figcaption|figure|footer|form|h[1-6r]|header|li|main|menu|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/;

export function textOf(node: ElementContent | RootContent): string {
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
