import type { Nodes, Parent, Root, RootContent } from 'mdast';
import { VFileMessage } from 'vfile-message';
import type { MarkMdast } from './mdast-augmentation.ts';
import { SKIP, visitMdast, visitMdastNodes } from './mdast-visit.ts';
import { pageOf, type SavedPage } from './single-dollar-math-writer.ts';

type Saved = Pick<SavedPage, 'write' | 'read'>;

const FORMATS_AND_LINKS: ReadonlySet<string> = new Set([
  'strong',
  'emphasis',
  'delete',
  'mark',
  'underline',
  'link',
  'linkReference',
]);

function holdsText(node: Nodes): node is Nodes & Parent {
  return (
    'children' in node &&
    node.children.some(({ type }) => type === 'text' || FORMATS_AND_LINKS.has(type))
  );
}

const MOST_LETTERS_READ_BACK = 100_000;

const MAY_BE_ANOTHER_SIGN = /[\\`*_~<>{}[\]&@]|%%|={3}|:\/\/|www\.|\$[^$]*\$/;

function lettersAround(node: Nodes): string {
  if (node.type === 'text') return node.value;
  if (node.type === 'inlineCode' || node.type === 'wikiLink' || node.type === 'tag') return 'x';
  if (node.type === 'inlineMath') return node.data?.sourceDelimiter === '$' ? '$x$' : '$$x$$';
  if (node.type === 'comment') return '%%';
  if (!FORMATS_AND_LINKS.has(node.type) || !('children' in node)) return '\n';
  const letters = lettersIn(node.children);
  return node.type === 'mark' ? `==${letters}==` : letters;
}

const lettersIn = (children: readonly Nodes[]): string => children.map(lettersAround).join('');

function mayBeMisread(letters: string, highlights: readonly MarkMdast[]): boolean {
  if (MAY_BE_ANOTHER_SIGN.test(letters)) return true;
  const inAndOut = letters.split('==');
  return (
    inAndOut.length !== 2 * highlights.length + 1 ||
    inAndOut.some((words, nth) => nth % 2 === 1 && words.includes('\n'))
  );
}

function highlightsIn(tree: Nodes): MarkMdast[] {
  const highlights: MarkMdast[] = [];
  visitMdast(tree, 'mark', (highlight) => {
    highlights.push(highlight);
  });
  return highlights;
}

function wordsIn(node: Nodes): string {
  switch (node.type) {
    case 'text':
    case 'inlineCode':
    case 'tag':
    case 'mdxTextExpression':
      return node.value.replace(/&#x20;|[^\p{L}\p{N}=]/gu, '');
    case 'wikiLink':
    case 'wikiLinkEmbed':
    case 'mdxJsxTextElement':
      return '';
    default:
      return 'children' in node ? node.children.map(wordsIn).join('') : '';
  }
}

function readBack(page: Root, { write, read }: Saved): MarkMdast[] {
  try {
    return highlightsIn(read(write(page)));
  } catch (error) {
    if (error instanceof VFileMessage) return [];
    throw error;
  }
}

interface Reading {
  readonly misread: readonly MarkMdast[];
  readonly found: number;
}

function readingOf(highlights: readonly MarkMdast[], page: Root, saved: Saved): Reading {
  const read = readBack(page, saved);
  const timesRead = new Map<string, number>();
  for (const highlight of read) {
    const words = wordsIn(highlight);
    timesRead.set(words, (timesRead.get(words) ?? 0) + 1);
  }
  const misread = highlights.filter((highlight) => {
    const words = wordsIn(highlight);
    const left = timesRead.get(words) ?? 0;
    timesRead.set(words, left - 1);
    return left <= 0;
  });
  return { misread, found: read.length };
}

function useTagsFor(tagged: readonly MarkMdast[], highlights: readonly MarkMdast[]): void {
  for (const highlight of highlights) highlight.data = { ...highlight.data, isMisread: false };
  for (const highlight of tagged) highlight.data = { ...highlight.data, isMisread: true };
}

const isBetter = (a: Reading, b: Reading): boolean =>
  a.misread.length < b.misread.length ||
  (a.misread.length === b.misread.length && a.found > b.found);

export function useTagsWhereMisread(tree: Nodes, saved: Saved): void {
  let lettersLeft = MOST_LETTERS_READ_BACK;
  visitMdastNodes(tree, (block) => {
    if (!holdsText(block)) return;
    const highlights = highlightsIn(block);
    if (highlights.length === 0) return SKIP;
    const letters = lettersIn(block.children);
    if (!mayBeMisread(letters, highlights)) return SKIP;
    lettersLeft -= letters.length;
    if (lettersLeft < 0) {
      useTagsFor(highlights, highlights);
      return SKIP;
    }
    const page = block.type === 'root' ? block : pageOf(block as RootContent);
    let tagged: readonly MarkMdast[] = [];
    useTagsFor(tagged, highlights);
    let best = readingOf(highlights, page, saved);
    for (const next of [best.misread, highlights]) {
      if (best.misread.length === 0) break;
      useTagsFor(next, highlights);
      const reading = readingOf(highlights, page, saved);
      if (isBetter(reading, best)) [tagged, best] = [next, reading];
    }
    useTagsFor(tagged, highlights);
    return SKIP;
  });
}
