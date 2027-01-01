import type { MarkdownManager } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { diffChars } from 'diff';
import { type AcceptsLines, holdSameWords, type LinePlaces } from './changed-lines.ts';
import { placesOfComponents, sourceAsWritten } from './component-places.ts';
import type { BlocksInLog } from './misread-lines.ts';
import type { TextAuthorship } from './storage/providers.ts';
import { type Hand, type Hands, whoDeletedBefore, writerOf } from './written-text.ts';

const LONGEST_EDIT = 500;

interface Change {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

function changesTo(lines: string, now: string): Change[] | undefined {
  const parts = diffChars(lines, now, { maxEditLength: LONGEST_EDIT });
  if (parts === undefined) return undefined;
  const changes: Change[] = [];
  let at = 0;
  let isTouching = false;
  for (const { value, added, removed } of parts) {
    const to = added ? at : at + value.length;
    if (added || removed) {
      const last = isTouching ? changes.pop() : undefined;
      const insert = (last?.insert ?? '') + (added ? value : '');
      changes.push({ from: last?.from ?? at, to, insert });
    }
    isTouching = added || removed;
    at = to;
  }
  return changes;
}

function whereItFits(lines: string, { from, to, insert }: Change): { start: number; end: number } {
  const size = insert.length;
  let start = from;
  let end = to;
  while (end < lines.length && lines[end] === insert[(end - to) % size]) end += 1;
  while (start > 0 && lines[start - 1] === insert[size - 1 - ((from - start) % size)]) start -= 1;
  return { start, end };
}

const isEscape = (insert: string): boolean => /^\\+$/.test(insert);

function writersOfDifference(hands: Hands, lines: string, change: Change): Hand[] {
  const { from, to, insert } = change;
  const { start, end } = from === to ? whereItFits(lines, change) : { start: from, end: to };
  const tookOut =
    insert === ''
      ? []
      : Array.from(hands.slice(start, end + 1), (digit) => whoDeletedBefore(digit));
  const missing = tookOut.filter((hand) => hand !== undefined);
  if (from === to && (missing.length > 0 || isEscape(insert))) return missing;
  const writers = Array.from(hands.slice(start, end)).filter((_, at) =>
    /\S/.test(lines[start + at]),
  );
  return [...writers.map(writerOf), ...missing];
}

function serverWroteWhatDiffers(hands: Hands, lines: string, now: string): boolean {
  const changes = changesTo(lines, now);
  if (changes === undefined) return false;
  const lineOf = ({ from }: Change): number => lines.slice(0, from).split('\n').length;
  const isBesideServer = ({ from, to }: Change): boolean =>
    [hands[from - 1], hands[to]].some(
      (digit) => digit !== undefined && writerOf(digit) === 'server',
    );
  return [...Map.groupBy(changes, lineOf).values()].every((inLine) => {
    const writers = inLine.flatMap((change) => writersOfDifference(hands, lines, change));
    return writers.length > 0
      ? writers.every((hand) => hand === 'server')
      : inLine.some(isBesideServer);
  });
}

const SPELLING_MARKS = new Set(['escapeMark', 'sourceLiteral', 'link']);

interface Shown {
  readonly signs: readonly string[];
  readonly formats: readonly (readonly string[])[];
  readonly links: readonly string[];
}

const plain = (...signs: string[]): Shown => ({ signs, formats: signs.map(() => []), links: [] });

function whatIsShown(node: JSONContent): Shown {
  const marks = node.marks ?? [];
  const links = marks.flatMap(({ attrs }) => (attrs?.href ? [String(attrs.href)] : []));
  if (node.type === 'text') {
    const signs = [...(node.text ?? '').replace(/\s/g, '')];
    const formats = marks.map(({ type }) => type).filter((type) => !SPELLING_MARKS.has(type));
    return { signs, formats: signs.map(() => formats), links };
  }
  if (node.type === 'hardBreak') return plain();
  const { componentName, props, checked, level } = node.attrs ?? {};
  if (!node.content) {
    const leaf = componentName === undefined ? [node.type, node.attrs] : [componentName, props];
    return { ...plain(JSON.stringify(leaf)), links };
  }
  const own = [
    ...(componentName === undefined ? [] : [`<${componentName}>`]),
    ...(node.type === 'heading' ? [`heading ${level}`] : []),
    ...(checked === true ? ['ticked'] : []),
  ];
  const parts = [plain(...own), ...node.content.map(whatIsShown)];
  return {
    signs: parts.flatMap(({ signs }) => signs),
    formats: parts.flatMap(({ formats }) => formats),
    links: [...links, ...parts.flatMap((part) => part.links)],
  };
}

const showSameSigns = (a: Shown, b: Shown): boolean => a.signs.join('\0') === b.signs.join('\0');

function showsAllOf(mdManager: MarkdownManager, lines: string, now: string): boolean {
  const old = whatIsShown(mdManager.parseWithFallback(lines));
  const next = whatIsShown(mdManager.parseWithFallback(now));
  return (
    showSameSigns(old, next) &&
    old.links.every((link) => next.links.includes(link)) &&
    old.formats.every((formats, at) => formats.every((type) => next.formats[at].includes(type)))
  );
}

const isCode = ({ marks = [] }: JSONContent): boolean => marks.some(({ type }) => type === 'code');

function withSharedMarks(pieces: readonly JSONContent[]): JSONContent[] {
  const keys = pieces.map(({ marks = [] }) => new Set(marks.map((mark) => JSON.stringify(mark))));
  return pieces.map((piece) => ({
    ...piece,
    marks: piece.marks?.filter((mark) => keys.every((own) => own.has(JSON.stringify(mark)))),
  }));
}

function withoutFormatsOnPartOfCode(node: JSONContent): JSONContent {
  const content: JSONContent[] = [];
  let code: JSONContent[] = [];
  for (const child of node.content ?? []) {
    if (isCode(child)) {
      code.push(child);
      continue;
    }
    content.push(...withSharedMarks(code), withoutFormatsOnPartOfCode(child));
    code = [];
  }
  return node.content ? { ...node, content: [...content, ...withSharedMarks(code)] } : node;
}

export function differOnlyOnPartOfCode(
  mdManager: MarkdownManager,
  page: JSONContent,
  other: JSONContent,
): boolean {
  const printed = (json: JSONContent): string =>
    mdManager.serialize(withoutFormatsOnPartOfCode(json));
  return printed(page) === printed(other);
}

function componentsAsWritten(node: JSONContent): string[] {
  const source = sourceAsWritten(node);
  const pictureWithBraces = node.attrs?.componentName === 'CommonMarkImage' && source.includes('{');
  if (source !== '' && (node.content || pictureWithBraces)) return [source];
  return (node.content ?? []).flatMap(componentsAsWritten);
}

function rangeThatDiffers(lines: string, now: string): [from: number, to: number] {
  const shorter = Math.min(lines.length, now.length);
  let from = 0;
  while (from < shorter && lines[from] === now[from]) from += 1;
  let same = 0;
  while (same < shorter - from && lines.at(-1 - same) === now.at(-1 - same)) same += 1;
  return [from, lines.length - same];
}

const TASK_BEFORE_FENCE =
  /^([ \t>]*(?:[-+*]|\d{1,9}[.)])[ \t]+\[[ xX]\] )&#x20;\r?\n[\s>]*(?=`{3,}|~{3,})/gm;

export function takesFromPage(
  mdManager: MarkdownManager,
  { textInStep, hands, holdsWholePast }: TextAuthorship,
  page: JSONContent,
  printedPage: string,
  { withMisreadCells, wereMisread, wereChangedOnPage }: BlocksInLog,
): AcceptsLines {
  const onlyMovedTaskFences =
    !holdsWholePast &&
    printedPage !== textInStep &&
    printedPage.replace(TASK_BEFORE_FENCE, '$1') === textInStep;
  const isInComponent = placesOfComponents(textInStep, componentsAsWritten(page));
  const changesComponent = (at: number, lines: string, now: string): boolean => {
    const [from, to] = rangeThatDiffers(lines, now);
    return isInComponent(at + from, at + to);
  };
  const isFromPage = (at: number, lines: string, now: string, places: LinePlaces): boolean =>
    !changesComponent(at, lines, now) &&
    (serverWroteWhatDiffers(hands.slice(at, at + lines.length + 1), lines, now) ||
      onlyMovedTaskFences ||
      ((!holdsWholePast || wereChangedOnPage(places, lines, now)) &&
        showsAllOf(mdManager, lines, now))) &&
    !(holdSameWords(lines, now) && wereMisread(places, lines, now));
  return (at, lines, now, places) => {
    const mixed = withMisreadCells(places, lines, now);
    if (mixed === undefined) return isFromPage(at, lines, now, places);
    return mixed !== lines && isFromPage(at, lines, mixed, places) && mixed;
  };
}
