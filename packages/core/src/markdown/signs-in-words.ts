import type { BlockContent, Heading, Html, Paragraph, Root, TableCell, Text } from 'mdast';
import { EXIT, type MdastVisitor, visitMdast, visitMdastNodes } from './mdast-visit.ts';
import type { TextRange } from './non-rendering-contexts.ts';
import { MAX_FALLBACK_PARSE_CHARS } from './parse-with-fallback.ts';
import { visitPage } from './readings-at.ts';

export type SpellWords = (text: Text, written: string) => string;
export type SignsOfPage = 'escaped' | 'bare';
type WriteBare = (page: Root, spell: SpellWords) => string;

const NOTE_SIGN = /%%|\{\/\*/;
const BRACE_OR_DOLLARS = /\{|\$\$/;
const ESCAPE_OR_SIGN = /\\(?:=+|.)|[{$]|={2,}/gs;
const NUMBERED_WORDS = /\0(\d+)\0([^\0]*)/g;
const BETWEEN_BLOCKS: Html = { type: 'html', value: '\0-\0' };

export function mayHoldNotes(tree: Root): boolean {
  let holdsNoteSign = false;
  visitMdastNodes(tree, (node) => {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    holdsNoteSign ||= Object.values(node).some(
      (part) => typeof part === 'string' && NOTE_SIGN.test(part),
    );
    return holdsNoteSign ? EXIT : undefined;
  });
  return holdsNoteSign;
}

function blocksWithBraces(tree: Root): BlockContent[] {
  const blocks: BlockContent[] = [];
  let unread = MAX_FALLBACK_PARSE_CHARS;
  const add: MdastVisitor<Paragraph | Heading | TableCell> = (node, _index, parent) => {
    const texts: Text[] = [];
    visitMdast(node, 'text', (text: Text) => {
      texts.push(text);
    });
    const length = texts.reduce((sum, { value }) => sum + value.length, 0);
    if (length > unread || !texts.some(({ value }) => BRACE_OR_DOLLARS.test(value))) return;
    unread -= length;
    const block: BlockContent =
      node.type === 'tableCell'
        ? { type: 'table', children: [{ type: 'tableRow', children: [node] }] }
        : node;
    const isInQuote = parent?.type === 'blockquote';
    blocks.push(isInQuote ? { type: 'blockquote', children: [block] } : block);
  };
  visitMdast(tree, 'paragraph', add);
  visitMdast(tree, 'heading', add);
  visitMdast(tree, 'tableCell', add);
  return blocks;
}

const signsIn = (text: string) =>
  [...text.matchAll(ESCAPE_OR_SIGN)].filter(([sign]) => !sign.startsWith('\\'));

function withBackslashes(written: string, isLetter: readonly boolean[]): string {
  let nth = 0;
  return written.replace(ESCAPE_OR_SIGN, (found) =>
    !found.startsWith('\\') && isLetter[nth++] ? `\\${found}` : found,
  );
}

function shownAsLetters(page: string): Uint8Array {
  const isLetter = new Uint8Array(page.length);
  const formulas: TextRange[] = [];
  visitPage(page, {
    node: (node, start, end) => {
      const isInSingleDollars = node.type === 'inlineMath' && !page.startsWith('$$', start);
      if (isInSingleDollars) formulas.push({ start, end });
      else if (!('children' in node && node.children.length > 0)) isLetter.fill(1, start, end);
    },
    source: (start, end) => isLetter.fill(1, start, end),
  });
  const isLoneDollar = (at: number) => page[at] === '$' && isLetter[at] === 1;
  for (const { start, end } of formulas) {
    if (isLoneDollar(start - 1) || isLoneDollar(end)) isLetter.fill(1, start, end);
  }
  return isLetter;
}

function lettersAmongSigns(
  blocks: readonly BlockContent[],
  writeBare: WriteBare,
): ReadonlyMap<Text, readonly boolean[]> {
  const letters = new Map<Text, readonly boolean[]>();
  if (blocks.length === 0) return letters;
  const signCounts: [Text, number][] = [];
  const children = blocks.flatMap((block) => [block, BETWEEN_BLOCKS]);
  const written = writeBare({ type: 'root', children }, (text, words) => {
    const nth = signCounts.push([text, signsIn(words).length]) - 1;
    return `\0${nth}\0${words}`;
  });
  for (const page of written.split(BETWEEN_BLOCKS.value)) {
    const isLetter = shownAsLetters(page.replace(NUMBERED_WORDS, '$2'));
    let start = page.indexOf('\0');
    for (const [, nth, piece] of page.matchAll(NUMBERED_WORDS)) {
      const [text, count] = signCounts[Number(nth)];
      const signs = signsIn(piece).slice(0, count);
      letters.set(
        text,
        signs.map(({ index }) => isLetter[start + index] === 1),
      );
      start += piece.length;
    }
  }
  return letters;
}

export function spellingOfSigns(tree: Root, writeBare: WriteBare): SpellWords {
  const letters = lettersAmongSigns(blocksWithBraces(tree), writeBare);
  return (text, written) => withBackslashes(written, letters.get(text) ?? []);
}
