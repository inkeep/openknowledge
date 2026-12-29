import { COMMENT_THREAD_MARK_NAME, findCommentThreadRanges } from '@inkeep/openknowledge-core';
import {
  holdsParserPlaceholder,
  restoreParserSource,
} from '@inkeep/openknowledge-core/markdown/parser-reservations';
import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node as PmNode, type Schema } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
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

const isStruckOnce = (node: PmNode): boolean =>
  node.marks.some(({ type, attrs }) => type.name === 'strike' && attrs.sourceDelimiter === '~');

const SPACE_OR_SIGN = /[\s\p{P}\p{S}]/u;

function isPartOfWord({ text }: PmNode, end: 'first' | 'last'): boolean {
  if (text === undefined) return true;
  return !SPACE_OR_SIGN.test(text.charAt(end === 'first' ? 0 : text.length - 1));
}

function isStruckInsideWord(block: PmNode): boolean {
  return block.children.some((node, index) => {
    const before = block.maybeChild(index - 1);
    if (!before || isStruckOnce(before) === isStruckOnce(node)) return false;
    return isStruckOnce(node) ? isPartOfWord(before, 'last') : isPartOfWord(node, 'first');
  });
}

function plainTextAt(block: PmNode, index: number): string {
  const node = block.maybeChild(index);
  const isLiteral = node?.marks.some(({ type }) => type.spec.code || type.name === 'escapeMark');
  return isLiteral ? '' : (node?.text ?? '');
}

const BREAK_TAG = /<br[ \t]*\/?>/;

const SIGN_BESIDE_BREAK_TAG = new RegExp(`[*_~]${BREAK_TAG.source}|${BREAK_TAG.source}[*_~]`);

function holdsSignsBesideBreakTag(block: PmNode): boolean {
  return block.children.some(({ type, attrs }, index) => {
    if (SIGN_BESIDE_BREAK_TAG.test(plainTextAt(block, index))) return true;
    return (
      type.name === 'hardBreak' &&
      attrs.hardBreakStyle === 'html' &&
      (/[*_~]$/.test(plainTextAt(block, index - 1)) || /^[*_~]/.test(plainTextAt(block, index + 1)))
    );
  });
}

const ADDRESS = String.raw`(?:https?:\/\/|www\.)[^[\]\s]+|[^[\]\s@]+@[^[\]\s@]+`;

const LINK_TO_ITSELF = new RegExp(String.raw`\[(${ADDRESS})\]\((?:mailto:|http:\/\/)?\1\)`, 'gu');

function holdsAddressInBrackets(block: PmNode): boolean {
  return block.children.some(({ text, marks }, index) => {
    const link = marks.find(({ type }) => type.name === 'link');
    return (
      link?.attrs.linkStyle === 'inline' &&
      `[${text}](${link.attrs.href})`.replace(LINK_TO_ITSELF, '') === '' &&
      plainTextAt(block, index - 1).endsWith('[') &&
      plainTextAt(block, index + 1).startsWith(']')
    );
  });
}

const holdsPlaceholder = (value: unknown): boolean =>
  typeof value === 'string'
    ? holdsParserPlaceholder(value)
    : value !== null && typeof value === 'object' && Object.values(value).some(holdsPlaceholder);

export function withPlaceholdersRestored(page: PmNode, source: string): PmNode {
  let holdsAny = false;
  page.descendants(({ attrs, marks }) => {
    holdsAny ||= holdsPlaceholder(attrs) || marks.some((mark) => holdsPlaceholder(mark.attrs));
    return !holdsAny;
  });
  if (!holdsAny || holdsParserPlaceholder(source)) return page;
  const restored = JSON.parse(JSON.stringify(page), (_key, value: unknown) =>
    typeof value === 'string' ? restoreParserSource(value) : value,
  );
  return page.type.schema.nodeFromJSON(restored);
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

const isSource = ({ type }: PmNode): boolean => !!type.spec.code || type.name === 'rawMdxFallback';

export function mayBeReadOtherwise(stored: PmNode): boolean {
  if (isSource(stored)) return false;
  const isCommentedOn = stored.children.some(({ marks }) =>
    marks.some(({ type }) => type.name === COMMENT_THREAD_MARK_NAME),
  );
  const block = isCommentedOn ? withoutWhatNoTextHolds(stored) : stored;
  return (
    isStruckInsideWord(block) || holdsSignsBesideBreakTag(block) || holdsAddressInBrackets(block)
  );
}

const BACKSLASH_OF_ESCAPE = /\\(?=[\p{P}\p{S}])/gu;

const breaksIn = ({ children }: PmNode): number =>
  children.filter(({ type }) => type.name === 'hardBreak').length;

function linksAndCodeIn({ children }: PmNode): string {
  const held = children.map(({ text, marks }) => {
    const href = marks.find(({ type }) => type.name === 'link')?.attrs.href;
    const isCode = marks.some(({ type }) => type.spec.code);
    return href === undefined && !isCode ? '' : JSON.stringify([href, isCode && text]);
  });
  return held.filter((value, index) => value !== '' && value !== held[index - 1]).join(' ');
}

function writtenLines(blocks: readonly PmNode[], print: (page: JSONContent) => string): string[] {
  const lines = blocks.map(withoutWhatNoTextHolds);
  const content = lines.map((line) => ({ type: 'paragraph', content: line.content.toJSON() }));
  const written = print({ type: 'doc', content })
    .trimEnd()
    .split(/\n{2,}/);
  return written.length === lines.length
    ? written.map((line, index) => {
        const words = line.replace(BACKSLASH_OF_ESCAPE, '').replace(LINK_TO_ITSELF, '$1');
        return `${breaksIn(lines[index])} ${linksAndCodeIn(lines[index])} ${words}`;
      })
    : [];
}

function piecesOf(line: PmNode): string[] {
  return line.children.flatMap((node) => {
    if (node.text !== undefined) return node.text.split('');
    const { marks: _, ...own } = node.toJSON();
    return [JSON.stringify(own), ...Array<string>(node.nodeSize - 1).fill('')];
  });
}

function placesIn(line: PmNode, stored: PmNode): (number | undefined)[] {
  const pieces = piecesOf(line);
  let place = 0;
  return piecesOf(stored).map((piece) => {
    while (piece !== '~' && pieces[place] === '~') place += 1;
    return pieces[place] === piece ? place++ : undefined;
  });
}

function withWhatNoTextHoldsOf(stored: PmNode, line: PmNode): PmNode {
  const { schema } = line.type;
  const { size } = withoutWhatNoTextHolds(stored).content;
  const spaces = stored.textBetween(size, stored.content.size);
  const { content } = line;
  const read = new Transform(
    stored.copy(spaces === '' ? content : content.append(Fragment.from(schema.text(spaces)))),
  );
  const places = placesIn(read.doc, stored);
  for (const { threadId, from, to } of findCommentThreadRanges(stored)) {
    const kept = places.slice(from, to).filter((place) => place !== undefined);
    const last = kept.at(-1);
    if (last !== undefined)
      read.addMark(kept[0], last + 1, schema.marks.commentThread.create({ threadId }));
  }
  return read.doc;
}

const holdsBreak = (line: PmNode) => BREAK_TAG.test(line.textContent) || breaksIn(line) > 0;

export function withLinesReadAgain(
  page: PmNode,
  again: PmNode,
  print: (page: JSONContent) => string,
): PmNode {
  const misread = textblocksOf(page).filter(mayBeReadOtherwise);
  const lines = textblocksOf(again).filter(
    (line) => !isSource(line) && (/[~[]/.test(line.textContent) || holdsBreak(line)),
  );
  const byText = Map.groupBy(
    writtenLines(lines, print).map((text, index) => ({ text, line: lines[index] })),
    ({ text }) => text,
  );
  const readAgain = new Map(
    writtenLines(misread, print).map((text, index) => {
      const [first, ...others] = byText.get(text) ?? [];
      const isOneReading = others.every(({ line }) => line.eq(first.line));
      return [misread[index], isOneReading ? first?.line : undefined];
    }),
  );
  const shown = (node: PmNode): PmNode => {
    if (node.isTextblock) {
      const line = readAgain.get(node);
      return line === undefined ? node : withWhatNoTextHoldsOf(node, line);
    }
    const children = node.children.map(shown);
    const isUnchanged = children.every((child, index) => child === node.child(index));
    return isUnchanged ? node : node.copy(Fragment.fromArray(children));
  };
  return shown(page);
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
