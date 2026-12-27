import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node as PmNode, type Schema } from '@tiptap/pm/model';
import { initProseMirrorDoc } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import type { LinePlaces } from './changed-lines.ts';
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

function blocksOfLines(
  page: PmNode,
  printed: string,
  print: (page: JSONContent) => string,
): (lines: LineRange) => readonly PmNode[] {
  const blocks: PmNode[] = [];
  const char = charNotIn(printed);
  const withNumbers = withSigns(page, (block) => `${char}${blocks.push(block) - 1}${char}`);
  const numbers = new RegExp(`${char}(\\d+)${char}`, 'gu');
  const blocksIn = linesOf(print(withNumbers)).map((line) =>
    Array.from(line.matchAll(numbers), ([, block]) => blocks[Number(block)]),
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

export type WereMisread = (places: LinePlaces) => boolean;

export function misreadLines(
  { wasReadAsItStands }: TextAuthorship,
  fragment: Y.XmlFragment,
  schema: Schema,
  printed: string,
  print: (page: JSONContent) => string,
  read: (printed: string) => JSONContent,
): WereMisread {
  let idsOf: ((lines: LineRange) => readonly string[]) | undefined;
  const idsOfLines = (): NonNullable<typeof idsOf> => {
    const { doc: page, mapping } = initProseMirrorDoc(fragment, schema);
    const otherwise = new Set<unknown>(
      blocksReadOtherwise(page, schema.nodeFromJSON(read(printed))),
    );
    const ids = new Map<unknown, string>();
    for (const [type, node] of mapping)
      if (type instanceof Y.XmlElement && otherwise.has(node)) ids.set(node, blockId(type));
    const blocksOf = blocksOfLines(page, printed, print);
    return (lines) => blocksOf(lines).flatMap((block) => ids.get(block) ?? []);
  };
  return ({ ofPage, inText }) => {
    idsOf ??= idsOfLines();
    return idsOf(ofPage).some((block) => wasReadAsItStands(block, inText));
  };
}
