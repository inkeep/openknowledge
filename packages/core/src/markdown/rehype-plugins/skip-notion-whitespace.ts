import type { Comment, Element, Root, RootContent, Text } from 'hast';
import type { Plugin } from 'unified';
import { wrapNotionCallouts } from './wrap-notion-callouts.ts';

const NOTION_COMMENT_RE = /notionvc:/i;
const LINE_END_TAGS =
  /^(?:aside|blockquote|br|details|div|figcaption|figure|h[1-6r]|li|ol|p|pre|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/;

export const rehypeSkipNotionWhitespace: Plugin<[{ callouts?: boolean }?], Root> = (options) => {
  return (tree) => {
    if (!hasNotionMarker(tree)) return;
    convertLiteralNewlinesToBreaks(tree);
    dropNotionMarkerComments(tree);
    if (options?.callouts !== false) wrapNotionCallouts(tree);
  };
};

function hasNotionMarker(node: Root | Element): boolean {
  if (!('children' in node) || !Array.isArray(node.children)) return false;
  for (const child of node.children) {
    if ((child as Comment).type === 'comment') {
      const value = String((child as Comment).value ?? '');
      if (NOTION_COMMENT_RE.test(value)) return true;
    }
    if ((child as Element).type === 'element') {
      if (hasNotionMarker(child as Element)) return true;
    }
  }
  return false;
}

function convertLiteralNewlinesToBreaks(node: Root | Element): void {
  if (!('children' in node) || !Array.isArray(node.children)) return;

  for (const child of node.children) {
    if (child.type === 'element' && child.tagName !== 'pre') {
      convertLiteralNewlinesToBreaks(child);
    }
  }

  const next: (Element | Text | Comment)[] = [];
  for (const [index, child] of node.children.entries()) {
    if ((child as Text).type !== 'text') {
      next.push(child as Element | Text | Comment);
      continue;
    }
    const value = String((child as Text).value ?? '');
    if (!value.includes('\n')) {
      next.push(child as Text);
      continue;
    }
    const lines = value.split('\n');
    const isAtStart = endsLine(node.children[index - 1] ?? node);
    const isAtEnd = endsLine(node.children[index + 1] ?? node);
    const parts = lines.slice(
      isAtStart ? lines.findIndex(hasWords) : 0,
      isAtEnd ? lines.findLastIndex(hasWords) + 1 : lines.length,
    );
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]) next.push({ type: 'text', value: parts[i] ?? '' } as Text);
      if (i < parts.length - 1) {
        next.push({
          type: 'element',
          tagName: 'br',
          properties: {},
          children: [],
        } as Element);
      }
    }
  }
  (node as Element).children = next as Element['children'];
}

function endsLine(node: Root | RootContent): boolean {
  return node.type === 'root' || (node.type === 'element' && LINE_END_TAGS.test(node.tagName));
}

function hasWords(line: string): boolean {
  return line.trim() !== '';
}

function dropNotionMarkerComments(node: Root | Element): void {
  if (!('children' in node) || !Array.isArray(node.children)) return;
  node.children = node.children.filter((c) => {
    if ((c as Comment).type !== 'comment') return true;
    return !NOTION_COMMENT_RE.test(String((c as Comment).value ?? ''));
  });
  for (const child of node.children) {
    if ((child as Element).type === 'element') {
      dropNotionMarkerComments(child as Element);
    }
  }
}
