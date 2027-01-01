import type { Heading, Nodes, Paragraph, Root, RootContent, TableCell } from 'mdast';
import type { InlineMath } from 'mdast-util-math';
import { VFileMessage } from 'vfile-message';
import { bracesThatNeverClose } from './autolink-void-html-guard.ts';
import { SKIP, visitMdast, visitMdastNodes } from './mdast-visit.ts';
import { normalizeReferenceLabel } from './reference-label.ts';
import { singleDollarFormulas } from './single-dollar-math-promoter.ts';

export interface SavedPage {
  readonly write: (page: Root) => string;
  readonly read: (source: string) => Root;
  readonly definedLabels: ReadonlySet<string>;
}

type TextBlock = Paragraph | Heading | TableCell;

const MAX_READINGS_PER_ROOT_BLOCK = 25;
const MOST_READINGS_PER_TEXT_BLOCK = 2;

const UNDERSCORE_OPENER = /(?<![A-Za-z0-9])_/;
const UNDERSCORE_CLOSER = /_(?![A-Za-z0-9])/;
const PAIRED_MARKUP = new RegExp(
  [
    /(?:(?<=\S)\*|\*(?=\S)).*(?:(?<=\S)\*|\*(?=\S))/,
    /([~`]).*\1/,
    /<(?=[A-Za-z/!@])[^<]*>/,
    /(?<!\\)\{[^{}]*\\\{/,
    /\]\(|\[\[|@|:\/\/|www\./,
  ]
    .map(({ source }) => source)
    .join('|'),
);

function isTextBlock(node: Nodes): node is TextBlock {
  return node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell';
}

function usesSingleDollars({ data }: InlineMath): boolean {
  return data?.sourceDelimiter === '$';
}

export function labelsInBrackets(formula: string): string[] {
  return [...formula.matchAll(/\[([^[\]]+)\]/g)].map(([, label]) => normalizeReferenceLabel(label));
}

function lettersOf(node: Nodes): string {
  if (node.type === 'inlineMath' && usesSingleDollars(node)) return `$${node.value}$`;
  if (node.type === 'text') return node.value;
  if (!('children' in node)) return '`';
  const letters = node.children.map(lettersOf).join('');
  return isTextBlock(node) || !letters.includes('$') ? letters : `*_${letters}_*`;
}

function mayBeMisread(block: TextBlock, formulas: readonly InlineMath[]): boolean {
  const letters = lettersOf(block);
  const paired = singleDollarFormulas(letters);
  if (formulas.some(({ value }, index) => value !== paired[index]?.tex)) return true;
  const opener = letters.search(UNDERSCORE_OPENER);
  if (opener !== -1 && UNDERSCORE_CLOSER.test(letters.slice(opener + 1))) return true;
  return PAIRED_MARKUP.test(letters);
}

export function pageOf(block: RootContent): Root {
  if (block.type !== 'tableCell') return { type: 'root', children: [block] };
  return {
    type: 'root',
    children: [{ type: 'table', children: [{ type: 'tableRow', children: [block] }] }],
  };
}

function withPlainBars({ value }: InlineMath): string {
  return value.replaceAll('\\vert ', '|');
}

function lostOnReading(formulas: InlineMath[], page: Root, { write, read }: SavedPage) {
  const timesRead = new Map<string, number>();
  const count = (formula: InlineMath, change: number) => {
    const times = (timesRead.get(withPlainBars(formula)) ?? 0) + change;
    timesRead.set(withPlainBars(formula), times);
    return times;
  };
  try {
    visitMdast(read(write(page)), 'inlineMath', (formula) => {
      count(formula, 1);
    });
  } catch (error) {
    if (!(error instanceof VFileMessage)) throw error;
  }
  for (const formula of formulas) if (!usesSingleDollars(formula)) count(formula, -1);
  return formulas.filter((formula) => usesSingleDollars(formula) && count(formula, -1) < 0);
}

function useDoubleDollars(formulas: InlineMath[]): void {
  for (const formula of formulas) {
    formula.data = { ...formula.data, sourceDelimiter: '$$' };
  }
}

export function mayRunOutOfReadings(formulasInRootBlock: number): boolean {
  return formulasInRootBlock * MOST_READINGS_PER_TEXT_BLOCK > MAX_READINGS_PER_ROOT_BLOCK;
}

export function doubleDollarsWhereMisread(tree: Root, saved: SavedPage): void {
  const namesDefinition = ({ value }: InlineMath) =>
    labelsInBrackets(value).some((label) => saved.definedLabels.has(label));
  for (const rootBlock of tree.children) {
    let readingsLeft = MAX_READINGS_PER_ROOT_BLOCK;
    visitMdastNodes(rootBlock, (block) => {
      if (!isTextBlock(block)) return;
      const formulas: InlineMath[] = [];
      visitMdast(block, 'inlineMath', (formula) => {
        formulas.push(formula);
      });
      const inSingleDollars = () => formulas.filter(usesSingleDollars);
      if (saved.definedLabels.size > 0) useDoubleDollars(inSingleDollars().filter(namesDefinition));
      const formulasToCheck = inSingleDollars();
      if (formulasToCheck.length === 0) return SKIP;
      if (bracesThatNeverClose(lettersOf(block)).length > 0) {
        useDoubleDollars(formulasToCheck);
        return SKIP;
      }
      if (!mayBeMisread(block, formulasToCheck)) return SKIP;
      const page = pageOf(block);
      const lost = () =>
        readingsLeft-- > 0 ? lostOnReading(formulas, page, saved) : inSingleDollars();
      const lostAtFirst = lost();
      useDoubleDollars(lostAtFirst);
      if (lostAtFirst.length > 0 && inSingleDollars().length > 0 && lost().length > 0) {
        useDoubleDollars(inSingleDollars());
      }
      return SKIP;
    });
  }
}
