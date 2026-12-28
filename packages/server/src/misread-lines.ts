import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node as PmNode, type Schema } from '@tiptap/pm/model';
import { initProseMirrorDoc } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { holdSameWords, type LinePlaces } from './changed-lines.ts';
import { sourceAsWritten } from './component-places.ts';
import { type LineRange, linesOf } from './line-forms.ts';
import { blockId } from './line-rows.ts';
import type { TextAuthorship } from './storage/providers.ts';

function inlineWithSign(inline: PmNode, sign: string): JSONContent[] {
  if (inline.isText) return [{ ...inline.toJSON(), text: inline.text?.replace(/$/gm, sign) }];
  return inline.type.name === 'hardBreak'
    ? [inline.toJSON()]
    : [inline.toJSON(), { type: 'text', text: sign }];
}

function withSigns(node: PmNode, signFor: (block: PmNode) => string): JSONContent {
  if (node.isLeaf || sourceAsWritten(node) !== '') return node.toJSON();
  const sign = node.isTextblock ? signFor(node) : undefined;
  const content = node.children.flatMap((child) =>
    sign === undefined ? [withSigns(child, signFor)] : inlineWithSign(child, sign),
  );
  return { ...node.toJSON(), content };
}

function charNotIn(text: string): string {
  const used = new Set(text.match(/[\u{F0000}-\u{10FFFF}]/gu));
  let code = 0xf0000;
  while (used.has(String.fromCodePoint(code))) code += 1;
  return String.fromCodePoint(code);
}

const piecesOfRow = (line: string): string[] => line.split(/(?<=(?<!\\)(?:\\\\)*)\|/);

const cellsOf = (line: string): string[] => piecesOfRow(line).map((cell) => cell.trim());

interface PlaceInLine {
  readonly node: PmNode;
  readonly cell: number;
}

function blocksOfLines(
  page: PmNode,
  printed: string,
  print: (page: JSONContent) => string,
): (lines: LineRange) => readonly PlaceInLine[] {
  const blocks: PmNode[] = [];
  const char = charNotIn(printed);
  const withNumbers = withSigns(page, (block) => `${char}${blocks.push(block) - 1}${char}`);
  const numbers = new RegExp(`${char}(\\d+)${char}`, 'gu');
  const blocksIn = linesOf(print(withNumbers)).map((line) =>
    cellsOf(line).flatMap((text, cell) =>
      Array.from(text.matchAll(numbers), ([, block]) => ({ node: blocks[Number(block)], cell })),
    ),
  );
  if (blocksIn.length !== linesOf(printed).length) return () => [];
  return ([from, to]) => blocksIn.slice(from, to).flat();
}

function textblocksOf(page: PmNode): PmNode[] {
  const blocks: PmNode[] = [];
  page.descendants((node) => {
    if (node.isTextblock) blocks.push(node);
    return !node.isTextblock;
  });
  return blocks;
}

function withoutWhatNoTextHolds(block: PmNode): PmNode {
  const { commentThread } = block.type.schema.marks;
  const words = block.children.map((node) => node.mark(commentThread.removeFromSet(node.marks)));
  const last = words.at(-1);
  if (last?.isText && last.marks.length === 0) {
    const kept = trimTrailingSpacesAndTabs(last.text ?? '');
    words.splice(-1, 1, ...(kept === '' ? [] : [last.type.schema.text(kept)]));
  }
  return block.copy(Fragment.fromArray(words));
}

function blocksReadOtherwise(page: PmNode, again: PmNode): PmNode[] {
  const [blocks, readAgain] = [page, again].map(textblocksOf);
  if (blocks.length !== readAgain.length) return [];
  return blocks.filter((block, at) => !withoutWhatNoTextHolds(block).eq(readAgain[at]));
}

interface Block {
  readonly id: string;
  readonly isReadOtherwise: boolean;
  readonly cell: number;
}

export interface BlocksInLog {
  readonly withMisreadCells: (places: LinePlaces, lines: string, now: string) => string | undefined;
  readonly wereMisread: (places: LinePlaces, lines: string, now: string) => boolean;
  readonly wereChangedOnPage: (places: LinePlaces, lines: string, now: string) => boolean;
}

export function blocksInLog(
  { wasReadAsItStands, wasChangedOnPage }: TextAuthorship,
  fragment: Y.XmlFragment,
  schema: Schema,
  printed: string,
  print: (page: JSONContent) => string,
  read: (printed: string) => JSONContent,
): BlocksInLog {
  let blocksAt: ((lines: LineRange) => readonly Block[]) | undefined;
  const findBlocks = (): NonNullable<typeof blocksAt> => {
    const { doc: page, mapping } = initProseMirrorDoc(fragment, schema);
    const otherwise = new Set<unknown>(
      blocksReadOtherwise(page, schema.nodeFromJSON(read(printed))),
    );
    const blocks = new Map<unknown, Omit<Block, 'cell'>>();
    for (const [type, node] of mapping)
      if (type instanceof Y.XmlElement)
        blocks.set(node, { id: blockId(type), isReadOtherwise: otherwise.has(node) });
    const nodesOf = blocksOfLines(page, printed, print);
    return (lines) =>
      nodesOf(lines).flatMap(({ node, cell }) => {
        const block = blocks.get(node);
        return block ? [{ ...block, cell }] : [];
      });
  };
  const blocksOf = ({ ofPage }: LinePlaces): readonly Block[] => {
    blocksAt ??= findBlocks();
    return blocksAt(ofPage);
  };
  const cellsWhereRow = (places: LinePlaces, lines: string, now: string): string[][] => {
    const cells = [lines, now].map(piecesOfRow);
    const isRow = linesOf(now).length === 1 && cells[0].length === cells[1].length;
    const holdsSeveral = () => new Set(blocksOf(places).map(({ id }) => id)).size > 1;
    return isRow && cells[0].length > 1 && holdsSeveral() ? cells : [[], []];
  };
  const blocksThatDiffer = (places: LinePlaces, lines: string, now: string): Block[] => {
    const [cells, cellsNow] = cellsWhereRow(places, lines, now);
    return blocksOf(places).filter(
      ({ cell }) => cells.length === 0 || cells[cell].trim() !== cellsNow[cell].trim(),
    );
  };
  const wasMisread = ({ id, isReadOtherwise }: Block, { inText }: LinePlaces): boolean =>
    isReadOtherwise && wasReadAsItStands(id, inText);
  return {
    withMisreadCells: (places, lines, now) => {
      const [cells, cellsNow] = cellsWhereRow(places, lines, now);
      if (cells.length === 0) return undefined;
      const misread = blocksOf(places).filter((block) => wasMisread(block, places));
      const fromText = new Set(
        misread.map(({ cell }) => cell).filter((at) => holdSameWords(cells[at], cellsNow[at])),
      );
      if (fromText.size === 0) return undefined;
      return cellsNow.map((cell, at) => (fromText.has(at) ? cells[at] : cell)).join('|');
    },
    wereMisread: (places, lines, now) =>
      blocksThatDiffer(places, lines, now).some((block) => wasMisread(block, places)),
    wereChangedOnPage: (places, lines, now) =>
      blocksOf(places).some(({ id }) => wasChangedOnPage(id)) &&
      blocksThatDiffer(places, lines, now).every(({ id }) => wasChangedOnPage(id)),
  };
}
