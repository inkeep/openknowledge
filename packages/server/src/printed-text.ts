import {
  type AuthoredText,
  authoredTextOf,
  type MarkdownManager,
  type PmStructuralNode,
} from '@inkeep/openknowledge-core';
import type { Nodes, RootContent } from 'mdast';
import { blockTextsOf } from './escaped-text-readback.ts';
import {
  type EditorMdastMemo,
  readEditorBlocks,
  rowsIn,
  shiftedOrigin,
} from './map-driven-splice.ts';

type ReadOptions = Parameters<MarkdownManager['parse']>[1];

interface PrintedText extends AuthoredText {
  readonly blocks: ReadonlySet<string>;
}

export interface PrintedTextReader {
  read(body: string, opts: ReadOptions): PrintedText;
}

function textOf(page: PmStructuralNode): PrintedText {
  return { ...authoredTextOf(page), blocks: blockTextsOf(page) };
}

function dependsOnOtherFiles(node: Nodes): boolean {
  return (
    node.type === 'wikiLinkEmbed' || ('children' in node && node.children.some(dependsOnOtherFiles))
  );
}

interface PagePart {
  readonly source: RootContent;
  readonly block: RootContent;
}

function partsOf(block: RootContent): readonly PagePart[] {
  const rows = rowsIn(block);
  if (rows.length === 0) return [{ source: block, block }];
  return rows.map((row) => ({ source: row, block: { ...block, children: [row] } as RootContent }));
}

export function createPrintedTextReader(
  mdManager: MarkdownManager,
  memo: EditorMdastMemo,
): PrintedTextReader {
  const known = new WeakMap<symbol, PrintedText>();

  const readInParts = (body: string, opts: ReadOptions): PrintedText => {
    const parts = readEditorBlocks(mdManager, body, memo)
      .flatMap(partsOf)
      .map(({ source, block }) => {
        const origin = shiftedOrigin(source);
        const text = known.get(origin) ?? textOf(mdManager.parseEditorMdast([block], opts));
        if (!dependsOnOtherFiles(source)) known.set(origin, text);
        return text;
      });
    return {
      all: parts.map(({ all }) => all).join(''),
      besideRawBlocks: parts.map(({ besideRawBlocks }) => besideRawBlocks).join(''),
      blocks: new Set(parts.flatMap(({ blocks }) => [...blocks])),
    };
  };

  return {
    read(body, opts) {
      try {
        return readInParts(body, opts);
      } catch {
        return textOf(mdManager.parseWithFallback(body, opts));
      }
    },
  };
}
