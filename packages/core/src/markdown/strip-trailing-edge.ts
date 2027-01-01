import type { Break, Nodes, Parent, RootContent, Text } from 'mdast';
import { SPACE_CHAR_REF } from './empty-task-item.ts';

const MARK_WRAPPERS = new Set(['strong', 'emphasis', 'delete', 'link', 'mark', 'comment']);

const HTML_BREAK_SPELLING = '<br />';

function isMarkdownBreak(node: RootContent | undefined): node is Break {
  if (node?.type !== 'break') return false;
  const sourceRaw = node.data?.sourceRaw;
  return typeof sourceRaw !== 'string' || sourceRaw.length === 0;
}

function respellAsHtmlBreak(node: Break): void {
  node.data ??= {};
  node.data.sourceRaw = HTML_BREAK_SPELLING;
  node.data.sourceStyle = 'html';
}

function isPlainText(node: RootContent | undefined): node is Text {
  if (node?.type !== 'text') return false;
  const sourceRaw = (node.data as { sourceRaw?: unknown } | undefined)?.sourceRaw;
  return typeof sourceRaw !== 'string' || sourceRaw.length === 0;
}

const SPACE = 0x20;
const TAB = 0x09;

export function trimTrailingSpacesAndTabs(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== SPACE && code !== TAB) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function isSpacesAndTabsOnly(value: string): boolean {
  return trimTrailingSpacesAndTabs(value) === '';
}

function hasNonWhitespaceContent(children: RootContent[]): boolean {
  return children.some((child) => !(isPlainText(child) && isSpacesAndTabsOnly(child.value)));
}

const isFormat = (node: RootContent): node is RootContent & Parent =>
  node.type !== 'comment' && MARK_WRAPPERS.has(node.type);

function withoutEmptied(children: RootContent[]): RootContent[] {
  return children.filter((child) => {
    if (isPlainText(child)) return child.value !== '';
    if (!isFormat(child) || child.children.length === 0) return true;
    child.children = withoutEmptied(child.children);
    return child.children.length > 0;
  });
}

function removeEmptyLines(paragraph: Parent): void {
  let isAtLineStart = true;
  let lastText: Text | undefined;
  const removeIn = (children: RootContent[]): void => {
    for (const child of children) {
      if (isFormat(child)) {
        removeIn(child.children);
      } else if (isPlainText(child)) {
        const text = child.value.replace(/(\r?\n)(?:[ \t]*\r?\n)+/g, '$1');
        child.value = isAtLineStart ? text.replace(/^\r?\n/, '') : text;
        if (child.value === '') continue;
        isAtLineStart = /\n[ \t]*$/.test(child.value);
        lastText = child;
      } else {
        isAtLineStart = isMarkdownBreak(child);
        lastText = undefined;
      }
    }
  };
  removeIn(paragraph.children as RootContent[]);
  if (lastText) lastText.value = lastText.value.replace(/\r?\n$/, '');
  paragraph.children = withoutEmptied(paragraph.children);
}

function stripTrailing(children: RootContent[], isWrapperContent = false): void {
  while (children.length > 0) {
    const last = children[children.length - 1];
    if (isMarkdownBreak(last)) {
      respellAsHtmlBreak(last);
      break;
    }
    if (last && MARK_WRAPPERS.has(last.type) && 'children' in last) {
      const inner = (last as Parent).children as RootContent[];
      stripTrailing(inner, true);
      if (inner.length === 0) {
        children.pop();
        continue;
      }
    }
    if (!isWrapperContent && isPlainText(last)) {
      const trimmed = trimTrailingSpacesAndTabs(last.value);
      if (trimmed !== last.value) {
        if (trimmed.length > 0) {
          last.value = trimmed;
          continue;
        }
        if (hasNonWhitespaceContent(children.slice(0, -1))) {
          children.pop();
          continue;
        }
        if (children.every((child) => isPlainText(child) && isSpacesAndTabsOnly(child.value))) {
          const first = children[0] as Text;
          first.value = first.value.charAt(0);
          children.splice(1);
        }
      }
    }
    break;
  }
}

const BLOCK_CONTAINERS = new Set(['paragraph', 'heading', 'tableCell']);

export function stripTrailingEdge(tree: Nodes, { keepsEmptyLines = false } = {}): void {
  const visit = (node: Nodes): void => {
    if (node.type === 'paragraph' && !keepsEmptyLines) removeEmptyLines(node);
    if (node.type === 'listItem' && typeof node.checked === 'boolean') {
      const [label, next] = node.children;
      if (label?.type === 'paragraph' && !hasNonWhitespaceContent(label.children)) {
        label.children =
          next && next.type !== 'list'
            ? [{ type: 'text', value: ' ', data: { sourceRaw: SPACE_CHAR_REF } }]
            : [];
      }
    }
    if (BLOCK_CONTAINERS.has(node.type) && 'children' in node) {
      stripTrailing((node as Parent).children as RootContent[]);
    }
    if ('children' in node) {
      for (const child of (node as Parent).children as Nodes[]) visit(child);
    }
  };
  visit(tree);
}
