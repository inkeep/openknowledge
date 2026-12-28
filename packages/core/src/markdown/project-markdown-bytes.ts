import type { Nodes, Root } from 'mdast';
import { visit } from 'unist-util-visit';

const encoder = new TextEncoder();

function literalBytes(value: string, indent: number) {
  let bytes = encoder.encode(value).byteLength;
  if (indent) {
    for (const char of value) {
      if (char === '\r' || char === '\n') bytes += indent;
    }
  }
  return bytes;
}

function escapedBytes(value: string, indent: number) {
  let bytes = 2 * literalBytes(value, indent);
  for (const char of value) {
    if (char === '\r' || char === '\n') bytes += 12;
  }
  return bytes;
}

function project(node: Nodes, indent: number, fillsColumns: boolean): number {
  let bytes = 32 + 3 * indent;
  if (node.type === 'table') {
    const widths: number[] = [];
    for (const row of node.children) {
      for (const [index, cell] of row.children.entries()) {
        const size = project(cell, 0, fillsColumns);
        widths[index] = Math.max(widths[index] ?? 0, size);
        bytes += size;
      }
    }
    const line = widths.reduce((sum, width) => sum + (fillsColumns ? width : 0) + 3, indent + 2);
    return bytes + (node.children.length + 1) * line;
  }

  if (node.type === 'blockquote') indent += 2;
  if (node.type === 'list') indent += node.ordered ? 28 : 4;
  if ('children' in node) {
    for (const child of node.children) bytes += project(child, indent, fillsColumns);
  }
  if (node.type === 'heading' && node.depth <= 2) return 2 * bytes;
  if (node.type === 'html') return bytes + literalBytes(node.value, indent);
  if ('value' in node) bytes += escapedBytes(node.value, indent);
  if (node.type === 'link' || node.type === 'image') {
    bytes += escapedBytes(node.url, indent);
    if (node.title) bytes += escapedBytes(node.title, indent);
    if (node.type === 'image' && node.alt) bytes += escapedBytes(node.alt, indent);
  }
  if (node.type === 'math' || node.type === 'inlineMath') {
    for (const char of node.value) {
      if (char === '$') bytes += 2;
      if (char === '|') bytes += 4;
    }
  }
  if (node.type === 'code' || node.type === 'inlineCode') {
    for (const char of node.value) {
      if (char === '`') bytes += 2;
    }
    if (node.type === 'code' && node.lang) bytes += 6 * literalBytes(node.lang, indent);
  }
  return bytes;
}

export function projectMarkdownBytes(tree: Root, { fillsColumns = true } = {}): number {
  return project(tree, 0, fillsColumns);
}

function textLength(node: Nodes): number {
  let length = 'value' in node ? node.value.length : 0;
  if (node.type === 'link' || node.type === 'image') {
    length += node.url.length + (node.title?.length ?? 0);
  }
  if (node.type === 'image') length += node.alt?.length ?? 0;
  if ('children' in node) {
    for (const child of node.children) length += textLength(child);
  }
  return length;
}

export function countColumnBlanks(tree: Root): number {
  let blanks = 0;
  visit(tree, 'table', (table) => {
    const lines = table.children.length + 1;
    const widths: number[] = [];
    for (const row of table.children) {
      for (const [index, cell] of row.children.entries()) {
        const length = textLength(cell);
        widths[index] = Math.max(widths[index] ?? 0, length);
        blanks -= length;
      }
    }
    for (const width of widths) blanks += lines * width;
  });
  return blanks;
}
