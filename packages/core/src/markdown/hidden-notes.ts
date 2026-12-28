import type { PhrasingContent, Text } from 'mdast';
import type { MdxJsxTextElement } from 'mdast-util-mdx-jsx';
import { restoreFromMdxString } from './autolink-void-html-guard.ts';
import { BACKSLASH_ESCAPE_PUA_MARK } from './backslash-escape-guard.ts';
import { applyPositionSliceToNode } from './position-slice.ts';
import { escapedValueOffsets, firstIndexNotBefore } from './promoter-position.ts';
import { UNDERLINE_TAGS } from './underline-promoter.ts';

const PLACEHOLDER = '\uFFFC';

const COMMENT_RE = /<!--[\s\S]*?--!?>/g;
const PERCENT_SIGN_RE = /(?<!%)%%(?!%)/g;
const LINE_END_RE = /[\r\n]/;

const LONGEST_AMOUNT = 20;
const ENDS_IN_AMOUNT_RE = /(?:^|[\s([*_~=])\d[\d.,]*$/;
const GOES_ON_AFTER_AMOUNT_RE = /[\s.,;:!?)\]*_~=]/;

function isPercentInWords(text: string, at: number): boolean {
  const before = text.slice(Math.max(at - LONGEST_AMOUNT, 0), at);
  return ENDS_IN_AMOUNT_RE.test(before) && GOES_ON_AFTER_AMOUNT_RE.test(text[at + 2] ?? ' ');
}

function canStandBetween(
  before: string | undefined,
  after: string | undefined,
  opens: boolean,
): boolean {
  const isBehindSpace = /^[\s%]?$/.test(before ?? '');
  const goesOn = /^[\s%.,;:!?)\]]?$/.test(after ?? '');
  return opens ? isBehindSpace || !goesOn : goesOn || !isBehindSpace;
}

type Format = ReadonlyMap<string, number>;

export interface Piece {
  readonly node: PhrasingContent;
  readonly start: number;
  readonly end: number;
  readonly pieces: readonly Piece[];
}

interface FormattedText {
  readonly start: number;
  readonly end: number;
  readonly format: Format;
}

interface Sign {
  readonly start: number;
  readonly end: number;
  readonly format: string;
  readonly isAmount: boolean;
  readonly opens: boolean;
  readonly closes: boolean;
}

type SignPair = readonly [open: Sign, close: Sign];

export interface HiddenNote {
  readonly start: number;
  readonly end: number;
}

export interface HiddenNotes {
  readonly words: string;
  readonly pieces: readonly Piece[];
  readonly notes: readonly HiddenNote[];
  readonly likelyNotes: readonly HiddenNote[];
  readonly leavesSign: boolean;
}

export function pieceAt(pieces: readonly Piece[], place: number): number {
  return firstIndexNotBefore(pieces.length, (index) => pieces[index].end <= place);
}

export function endsLine({ type, position }: PhrasingContent): boolean {
  return type === 'break' || (position?.end.line ?? 0) > (position?.start.line ?? 0);
}

function isBareAddress(node: PhrasingContent): boolean {
  const start = node.position?.start.offset;
  return node.type === 'link' && node.children[0]?.position?.start.offset === start;
}

function isUnderline({ name, attributes }: MdxJsxTextElement): boolean {
  return UNDERLINE_TAGS.has(name ?? '') && attributes.length === 0;
}

function formatReader(source: string): (outer: Format, node: PhrasingContent) => Format {
  const ids = new Map<unknown, number>();
  const idOf = (written: unknown): number => {
    const id = ids.get(written) ?? ids.size;
    ids.set(written, id);
    return id;
  };
  const within = (outer: Format, kind: string, written: unknown): Format =>
    outer.has(kind) ? outer : new Map([...outer, [kind, idOf(written)] as const].sort());
  return (outer, node) => {
    if (isBareAddress(node)) return outer;
    if (node.type === 'mdxJsxTextElement') {
      if (node.name === 'mark') return within(outer, 'mark', node.name);
      if (isUnderline(node)) return within(outer, 'underline', node.name);
      return new Map([[node.type, idOf(node)]]);
    }
    const written = { ...node, data: { ...node.data } };
    applyPositionSliceToNode(written, source);
    const data = { ...written.data, sourceRaw: null };
    return within(
      outer,
      node.type,
      JSON.stringify({ ...written, children: null, position: null, data }),
    );
  };
}

function withoutEscapes(node: Text): string {
  const escapedOpener = `${BACKSLASH_ESCAPE_PUA_MARK}<`;
  const value = restoreFromMdxString(node.value).replaceAll(escapedOpener, '  ');
  const escaped = escapedValueOffsets(node);
  if (escaped === null) return value;
  return value.replace(/./g, (char, at) => (escaped.has(at) ? PLACEHOLDER : char));
}

function readWords(
  nodes: readonly PhrasingContent[],
  source: string,
): { words: string; pieces: Piece[]; texts: FormattedText[] } {
  const formatIn = formatReader(source);
  const texts: FormattedText[] = [];
  let words = '';
  let lastLineEnd = -1;
  const read = (node: PhrasingContent, format: Format): Piece => {
    const start = words.length;
    let pieces: Piece[] = [];
    if (node.type === 'text') {
      words += withoutEscapes(node);
      texts.push({ start, end: words.length, format });
      if (LINE_END_RE.test(node.value)) lastLineEnd = start;
    } else if ('children' in node) {
      const inner = formatIn(format, node);
      pieces = node.children.map((child) => read(child, inner));
    } else if (node.type !== 'break') {
      words += PLACEHOLDER;
    }
    if (endsLine(node) && lastLineEnd < start) {
      words += '\n';
      lastLineEnd = start;
    }
    return { node, start, end: words.length, pieces };
  };
  const pieces = nodes.map((node) => read(node, new Map()));
  return { words, pieces, texts };
}

function signsIn(words: string, texts: readonly FormattedText[]): Sign[] {
  return texts.flatMap(({ start: textStart, end: textEnd, format }) => {
    const found = [...words.slice(textStart, textEnd).matchAll(PERCENT_SIGN_RE)];
    if (found.length === 0) return [];
    const key = [...format].join();
    return found.map(({ index }): Sign => {
      const start = textStart + index;
      const end = start + 2;
      const isAmount = isPercentInWords(words, start);
      return {
        start,
        end,
        format: key,
        isAmount,
        opens: !isAmount && canStandBetween(words[start - 1], words[end], true),
        closes: canStandBetween(words[start - 1], words[end], false),
      };
    });
  });
}

function pairsInOrder(signs: readonly Sign[]): SignPair[] {
  return signs.flatMap((open, nth): SignPair[] => (nth % 2 === 0 ? [[open, signs[nth + 1]]] : []));
}

function standInPairs(signs: readonly Sign[]): boolean {
  const standsRight = ({ opens, closes }: Sign, nth: number) => (nth % 2 === 0 ? opens : closes);
  return signs.length % 2 === 0 && signs.every(standsRight);
}

function pairsInFormat(signs: readonly Sign[]): SignPair[] {
  const marks = signs.filter(({ isAmount }) => !isAmount);
  const clear = [signs, marks].find(standInPairs);
  if (clear) return pairsInOrder(clear);
  return signs.length % 2 === 0 ? pairsInOrder(signs) : [];
}

function inEachFormat(signs: readonly Sign[]): Sign[][] {
  const byFormat = new Map<string, Sign[]>();
  for (const sign of signs) {
    const inFormat = byFormat.get(sign.format);
    if (inFormat) inFormat.push(sign);
    else byFormat.set(sign.format, [sign]);
  }
  return [...byFormat.values()];
}

function pairsAcrossFormats(signs: readonly Sign[]): SignPair[] {
  const pairs: SignPair[] = [];
  const open: Sign[] = [];
  for (const sign of signs) {
    const opener = sign.closes ? open.pop() : undefined;
    if (opener) pairs.push([opener, sign]);
    else if (sign.opens) open.push(sign);
  }
  return pairs.filter(([opener, closer]) => opener.format !== closer.format);
}

function noteOf([open, close]: SignPair): HiddenNote {
  return { start: open.start, end: close.end };
}

export function hiddenNotesIn(nodes: readonly PhrasingContent[], source: string): HiddenNotes {
  const { words, pieces, texts } = readWords(nodes, source);
  const lastEnd = Math.max(words.lastIndexOf('-->'), words.lastIndexOf('--!>'), 0);
  const closed = words.slice(0, lastEnd) + words.slice(lastEnd).replaceAll('<!--', '    ');
  const comments = Array.from(closed.matchAll(COMMENT_RE), ({ 0: found, index }) => ({
    start: index,
    end: index + found.length,
  }));
  const uncommented = closed.replace(COMMENT_RE, (found) => PLACEHOLDER.repeat(found.length));
  const inFormats = inEachFormat(signsIn(uncommented, texts));
  const pairedUp = inFormats.filter((signs) => signs.length % 2 === 0);
  const withStray = inFormats.filter((signs) => signs.length % 2 === 1);
  const pairs = pairedUp.flatMap(pairsInFormat);
  const besideStray = withStray.flatMap(pairsInFormat);
  const isInNote = new Set(besideStray.flat());
  const left = withStray.flat().sort((a, b) => a.start - b.start);
  const across = pairsAcrossFormats(left.filter((sign) => !isInNote.has(sign)));
  const inOnePiece = across.filter(
    ([open, close]) => pieceAt(pieces, open.start) === pieceAt(pieces, close.start),
  );
  const likely = [...pairs, ...besideStray, ...across].filter(([open]) => !open.isAmount);
  return {
    words,
    pieces,
    notes: [...comments, ...pairs.map(noteOf)].sort((a, b) => a.start - b.start),
    likelyNotes: [...comments, ...likely.map(noteOf)],
    leavesSign: left.length > 2 * inOnePiece.length,
  };
}
