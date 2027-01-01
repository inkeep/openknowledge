import type { Heading, Image, Nodes, Paragraph, Root, TableCell, Text } from 'mdast';
import { toString as mdastToString } from 'mdast-util-to-string';
import { VFileMessage } from 'vfile-message';
import { SKIP, visitMdast, visitMdastNodes } from './mdast-visit.ts';
import { pageOf, type SavedPage } from './single-dollar-math-writer.ts';

type TextBlock = Paragraph | Heading | TableCell;

interface Run {
  readonly written: string;
  readonly isWords: boolean;
}

const DOLLAR_RUN = /\$\$+/g;
const NOTE_MARK = /%%|<!--|-->/;
const NONE: ReadonlySet<number> = new Set();

function isTextBlock(node: Nodes): node is TextBlock {
  return node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell';
}

function runsInOrder(node: Nodes, runsOf: (words: Text | Image) => Run[]): Run[] {
  const raw = (letters: unknown) =>
    Array.from(String(letters ?? '').matchAll(DOLLAR_RUN), ([written]) => ({
      written,
      isWords: false,
    }));
  if (node.type === 'text') return runsOf(node);
  if (node.type === 'inlineMath') {
    const delimiter = raw(node.data?.sourceDelimiter ?? '$$');
    return [...delimiter, ...raw(node.value), ...delimiter];
  }
  if ('value' in node) return raw(node.value);
  const inside =
    'children' in node ? node.children.flatMap((child) => runsInOrder(child, runsOf)) : [];
  if (node.type === 'image') inside.push(...runsOf(node));
  return 'url' in node ? [...inside, ...raw(node.url), ...raw(node.title)] : inside;
}

function runsInWords(words: unknown, escaped: ReadonlySet<number>, isHeading: boolean): Run[] {
  return Array.from(String(words ?? '').matchAll(DOLLAR_RUN), ({ 0: run, index }) => {
    let written = '';
    let place = 0;
    for (let at = index; at < index + run.length; at++, place++) {
      if (escaped.has(at)) place = 0;
      const opensPair = !isHeading && place % 2 === 0 && at + 1 < index + run.length;
      written += escaped.has(at) || opensPair ? '\\$' : '$';
    }
    return { written, isWords: true };
  });
}

function makeFormula(runs: readonly Run[]): boolean {
  const opened = new Set<number>();
  return runs.some(({ written, isWords }) =>
    Array.from(written.matchAll(/(\\?)(\$+)/g)).some(([, backslash, signs]) => {
      const closes = opened.has(signs.length);
      const left = signs.length - backslash.length;
      if (isWords && left > 1) opened.add(left);
      return closes;
    }),
  );
}

export function escapeDollarsThatPairUp(tree: Root): void {
  visitMdastNodes(tree, (block) => {
    if (!isTextBlock(block)) return;
    const isHeading = block.type === 'heading';
    const byWordsAlone = (node: Text | Image) =>
      runsInWords(node.type === 'text' ? node.value : node.alt, NONE, isHeading);
    const runs = runsInOrder(block, byWordsAlone);
    if (runs.length === 0) return SKIP;
    const picturesTakeAll = makeFormula(runs);
    if (picturesTakeAll) {
      visitMdast(block, 'image', (image) => {
        image.data = { ...image.data, dollarsPairUp: true };
      });
    }
    const asWritten = (node: Text | Image) => {
      if (node.type === 'image') return picturesTakeAll ? [] : byWordsAlone(node);
      const escaped = new Set(node.data?.escapedChars?.map(({ offset }) => offset));
      return runsInWords(node.value, escaped, isHeading);
    };
    if (!makeFormula(runsInOrder(block, asWritten))) return SKIP;
    visitMdast(block, 'text', (text) => {
      escapeDollarsAt(
        text,
        Array.from(text.value.matchAll(DOLLAR_RUN)).flatMap(({ 0: run, index }) =>
          Array.from(run, (_sign, place) => index + place),
        ),
      );
    });
    return SKIP;
  });
}

function escapeDollarsAt(text: Text, offsets: readonly number[]): void {
  const escaped = new Map(text.data?.escapedChars?.map((entry) => [entry.offset, entry]));
  for (const offset of offsets) escaped.set(offset, { offset, char: '$' });
  const escapedChars = [...escaped.values()].sort((a, b) => a.offset - b.offset);
  if (escapedChars.length > 0) text.data = { ...text.data, escapedChars };
}

function mayTakeInNote(written: string): boolean {
  const behindFirst = written.slice(written.indexOf('$') + 1);
  const mark = behindFirst.search(NOTE_MARK);
  return mark !== -1 && /\S\$(?!\d)/.test(behindFirst.slice(mark));
}

function readBack(block: TextBlock, { write, read }: SavedPage): Root | null {
  const page = pageOf(block);
  visitMdast(block, 'linkReference', ({ identifier, label }) => {
    page.children.push({ type: 'definition', identifier, label, url: 'x' });
  });
  const written = write(page);
  if (!mayTakeInNote(written)) return null;
  try {
    return read(written);
  } catch (error) {
    if (error instanceof VFileMessage) return null;
    throw error;
  }
}

function formulaTakesInNote(page: Root): boolean {
  let takesIn = false;
  visitMdast(page, 'inlineMath', ({ value }) => {
    takesIn ||= NOTE_MARK.test(value);
  });
  return takesIn;
}

function wordsOfNotes(page: Root): string {
  const notes: string[] = [];
  visitMdastNodes(page, (node) => {
    if (node.type === 'comment' || node.type === 'commentBlock') notes.push(mdastToString(node));
  });
  return notes.join('\n').replace(/\\?\$/g, '');
}

export function escapeDollarsAroundNotes(tree: Root, saved: SavedPage): void {
  visitMdastNodes(tree, (block) => {
    if (!isTextBlock(block)) return;
    if (!mdastToString(block).includes('$')) return SKIP;
    const bare = readBack(block, saved);
    if (bare === null || !formulaTakesInNote(bare)) return SKIP;
    const before: [Text, Text['data']][] = [];
    visitMdast(block, 'text', (text) => {
      before.push([text, text.data]);
      escapeDollarsAt(
        text,
        Array.from(text.value.matchAll(/\$/g), ({ index }) => index),
      );
    });
    const escaped = readBack(block, saved);
    if (escaped !== null && wordsOfNotes(escaped) !== wordsOfNotes(bare)) return SKIP;
    for (const [text, data] of before) text.data = data;
    return SKIP;
  });
}

export function escapeDollarRuns(written: string): string {
  return written.replace(/(?:\\?\$){2,}/g, (run) => '\\$'.repeat(run.split('$').length - 1));
}
