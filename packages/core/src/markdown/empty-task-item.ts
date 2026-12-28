import type { ListItem, Nodes } from 'mdast';
import { visitMdast } from './mdast-visit.ts';

export const SPACE_CHAR_REF = '&#x20;';

function isMintedSpace(text: Nodes): boolean {
  if (text.type !== 'text' || text.value !== SPACE_CHAR_REF) return false;
  const spans = text.data?.entityRefSpans;
  if (!Array.isArray(spans) || spans.length !== 1) return false;
  const span = spans[0];
  return span?.offset === 0 && span.length === SPACE_CHAR_REF.length && span.raw === SPACE_CHAR_REF;
}

function restoreEmptyTaskItem(item: ListItem): void {
  const [paragraph, next] = item.children;
  if (paragraph?.type !== 'paragraph' || paragraph.children.length !== 1) return;
  const [text] = paragraph.children;
  if (typeof item.checked === 'boolean') {
    if (isMintedSpace(text)) paragraph.children = [];
    return;
  }
  if (next && next.type !== 'list') return;
  if (text.type !== 'text' || !/^\[[ xX]\]$/.test(text.value)) return;
  const pos = text.position;
  if (!pos || pos.start.line !== item.position?.start.line) return;
  if (pos.end.column - pos.start.column !== text.value.length) return;
  item.checked = text.value !== '[ ]';
  paragraph.children = [];
  if (text.value === '[X]') item.data = { ...item.data, sourceCheckboxChar: 'X' };
}

export function restoreEmptyTaskItems(tree: Nodes): void {
  visitMdast(tree, 'list', (list, _index, parent) => {
    for (const item of list.children) {
      if (parent?.type === 'root' && item.position && item.position.start.column > 4) continue;
      restoreEmptyTaskItem(item);
    }
  });
}

export function emptyTaskItemUnmintPlugin() {
  return restoreEmptyTaskItems;
}
