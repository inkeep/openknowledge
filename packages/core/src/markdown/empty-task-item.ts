import type { ListItem, Nodes, Paragraph, Root, Text } from 'mdast';
import { visitMdastNodes } from './mdast-visit.ts';

const SPACE_CHAR_REF = '&#x20;';

function isTaskItem(node: Nodes): node is ListItem {
  return node.type === 'listItem' && typeof (node as ListItem).checked === 'boolean';
}

function isEmptyParagraph(node: ListItem['children'][number] | undefined): node is Paragraph {
  return node?.type === 'paragraph' && (node.children?.length ?? 0) === 0;
}

function isMintedEmptyParagraph(node: ListItem['children'][number] | undefined): node is Paragraph {
  if (node?.type !== 'paragraph' || (node.children?.length ?? 0) !== 1) return false;
  const text = node.children[0];
  if (text?.type !== 'text' || text.value !== SPACE_CHAR_REF) return false;
  const spans = text.data?.entityRefSpans;
  if (!Array.isArray(spans) || spans.length !== 1) return false;
  const span = spans[0];
  return span?.offset === 0 && span.length === SPACE_CHAR_REF.length && span.raw === SPACE_CHAR_REF;
}

export function mintEmptyTaskItemContent(tree: Nodes): void {
  visitMdastNodes(tree, 'listItem', (node: ListItem) => {
    const firstLine = node.children?.[0];
    if (!isTaskItem(node) || !isEmptyParagraph(firstLine)) return;
    const minted: Text = { type: 'text', value: ' ', data: { sourceRaw: SPACE_CHAR_REF } };
    firstLine.children = [minted];
  });
}

function unmintEmptyTaskItemContent(tree: Nodes): void {
  visitMdastNodes(tree, 'listItem', (node: ListItem) => {
    const firstLine = node.children?.[0];
    if (!isTaskItem(node) || !isMintedEmptyParagraph(firstLine)) return;
    if (node.children[1]?.type === 'list') return;
    firstLine.children = [];
  });
}

export function emptyTaskItemUnmintPlugin() {
  return (tree: Root) => {
    unmintEmptyTaskItemContent(tree);
  };
}
