import type { MarkdownManager } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { diffChars } from 'diff';
import type { AcceptsLines } from './changed-lines.ts';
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

function misreadComponents(mdManager: MarkdownManager, node: JSONContent): string[] {
  const { sourceDirty, sourceRaw } = node.attrs ?? {};
  if (node.content && sourceDirty === false && typeof sourceRaw === 'string' && sourceRaw) {
    const read = whatIsShown(mdManager.parseWithFallback(sourceRaw));
    return showSameSigns(read, whatIsShown(node)) ? [] : [sourceRaw];
  }
  return (node.content ?? []).flatMap((child) => misreadComponents(mdManager, child));
}

function placesOfComponent(text: string, source: string): { from: number; to: number }[] {
  const component = source.split('\n').map((line) => line.trim());
  const lines = text.split('\n');
  const starts = [0];
  for (const line of lines) starts.push((starts.at(-1) ?? 0) + line.length + 1);
  return lines.flatMap((_line, first) =>
    component.every((line, at) => lines[first + at]?.trim() === line)
      ? [{ from: starts[first], to: starts[first + component.length] }]
      : [],
  );
}

export function takesFromPage(
  mdManager: MarkdownManager,
  { textInStep, hands, holdsWholePast }: TextAuthorship,
  page: JSONContent,
): AcceptsLines {
  const misread = misreadComponents(mdManager, page).flatMap((source) =>
    placesOfComponent(textInStep, source),
  );
  return (at, lines, now) =>
    !misread.some(({ from, to }) => from < at + lines.length && at < to) &&
    (serverWroteWhatDiffers(hands.slice(at, at + lines.length + 1), lines, now) ||
      (!holdsWholePast && showsAllOf(mdManager, lines, now)));
}
