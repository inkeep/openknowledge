import { DOMSerializer, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { offPageDocument } from '../utils/page-serializer.ts';
import { delimiterOf } from './inline-math-clipboard.ts';
import { sourceFallbackFormFor } from './non-portable-render-source-fallback.ts';
import { textOfParagraphs } from './serialize.ts';

export type VisibleBlock = string | string[];

export function visibleBlocks(doc: ProseMirrorNode): VisibleBlock[] {
  const serializer = DOMSerializer.fromSchema(doc.type.schema);
  const offPage = { document: offPageDocument() };
  return renderedBlocks(doc, (leaf) => serializer.serializeNode(leaf, offPage));
}

function renderedBlocks(
  doc: ProseMirrorNode,
  draw: (leaf: ProseMirrorNode) => Node,
): VisibleBlock[] {
  const blocks: VisibleBlock[] = [];
  doc.descendants((node) => {
    if (node.type.spec.tableRole === 'row') {
      blocks.push(node.children.map((cell) => textOfBlocks(renderedBlocks(cell, draw))));
      return false;
    }
    const sourceForm = sourceFallbackFormFor(node);
    if (sourceForm) {
      blocks.push(sourceForm.source);
      return false;
    }
    if (node.isTextblock) {
      blocks.push(node.textBetween(0, node.content.size, '', (leaf) => leafText(leaf, draw)));
      return false;
    }
    if (node.isBlock && node.isLeaf) {
      const text = leafText(node, draw);
      if (text) blocks.push(text);
    }
    return true;
  });
  return blocks;
}

export function textOfBlocks(blocks: readonly VisibleBlock[]): string {
  return textOfParagraphs(blocks.flat());
}

function leafText(leaf: ProseMirrorNode, draw: (leaf: ProseMirrorNode) => Node): string {
  if (leaf.type.name === 'hardBreak') return '\n';
  if (leaf.type.name === 'mathInline') {
    const delimiter = delimiterOf(leaf.attrs.sourceDelimiter);
    return `${delimiter}${String(leaf.attrs.formula ?? '')}${delimiter}`;
  }
  return draw(leaf).textContent ?? '';
}
