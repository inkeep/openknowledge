import { documentBodyLineEnding, spellLineEndings } from '@inkeep/openknowledge-core';
import { isProseAfterAmount } from '@inkeep/openknowledge-core/markdown';
import {
  type ChangedLines,
  changedLines,
  inNewForm,
  linesOf,
  type NewForm,
  placesIn,
} from './line-forms.ts';

const FENCE = /^((?:[\s>]|[-*+]\s|\d+[.)]\s|\[.\]\s)*)(`{3,}|~{3,}|\$\$(?=\s*$))/;

function literalLines(lines: readonly string[]): boolean[] {
  let open: { readonly column: number; readonly sign: string } | undefined;
  return lines.map((line) => {
    const [, lead = '', sign] = FENCE.exec(line) ?? [];
    const words = line.search(/[^\s>]/);
    if (open && words !== -1 && words < open.column) open = undefined;
    const isInside = open !== undefined;
    if (open === undefined) open = sign === undefined ? undefined : { column: lead.length, sign };
    else if (sign?.startsWith(open.sign)) open = undefined;
    return isInside || sign !== undefined;
  });
}

function holdsHalfANote(lines: readonly string[]): boolean {
  let isOpen = false;
  for (const [sign] of lines.join('').matchAll(/<!--|-->/g)) {
    if (sign === '-->' && !isOpen) return true;
    isOpen = sign === '<!--';
  }
  return isOpen;
}

const markersOf = (line: string): string =>
  /^(?:[\s>]|(?:\\?[-*+]|\d+\\?[.)]|\\?\[[ xX]\])(?=\s|$))*(?:\\?\|)?/.exec(line)?.[0] ?? '';

const itemsOf = (line: string): string =>
  markersOf(line)
    .replace(/[\s>\\]/g, '')
    .replace(/\d+[.)]/g, '1.')
    .replace(/[*+]/g, '-');

function signsOfLine(line: string): string {
  const rest = line.slice(markersOf(line).length);
  return itemsOf(line) + (rest.replace(/[^\p{L}\p{M}\p{N}]/gu, '') || rest.replace(/[\s\\]/g, ''));
}

const signsOf = (lines: readonly string[]): string =>
  lines
    .join('')
    .replace(/\]\((?:\\[\s\S]?|[^\\)])*(\)|$)/g, (target, end) => (end === '' ? target : ''))
    .replace(/&(?:#x?[0-9a-f]+|[a-z]+);|\\vert\b/gi, '')
    .split(/\r?\n|<br \/>/)
    .map(signsOfLine)
    .join('');

function holdsAllOf(now: readonly string[], old: readonly string[]): boolean {
  const signs = [...signsOf(old)];
  let met = 0;
  for (const sign of signsOf(now)) if (sign === signs[met]) met += 1;
  return met === signs.length;
}

const pricesAsFormulasIn = (lines: readonly string[]): number =>
  Array.from(lines.join('').matchAll(/\$\$([^$\n]+)\$\$/g)).filter(([, formula]) =>
    isProseAfterAmount(formula),
  ).length;

const isOneLineWithMore = (old: readonly string[], now: readonly string[]): boolean =>
  old.length === 1 &&
  now.length === 1 &&
  itemsOf(old[0]) === itemsOf(now[0]) &&
  /[\p{L}\p{N}]/u.test(signsOf(old)) &&
  holdsAllOf(now, old);

const keyOf = (line: string): string => signsOf([line]) || line.trim();

const rowsOf = ({ from, to, nowFrom }: ChangedLines): ChangedLines[] =>
  Array.from({ length: to - from }, (_, row) => ({
    from: from + row,
    to: from + row + 1,
    nowFrom: nowFrom + row,
    nowTo: nowFrom + row + 1,
  }));

function rangesOf(before: readonly string[], now: readonly string[]): ChangedLines[] | undefined {
  const hunks = changedLines(before.map(keyOf), now.map(keyOf));
  if (hunks === undefined) return undefined;
  let [from, nowFrom] = [0, 0];
  const end = { from: before.length, to: before.length, nowFrom: now.length, nowTo: now.length };
  return [...hunks, end].flatMap((hunk) => {
    const kept = rowsOf({ from, to: hunk.from, nowFrom, nowTo: hunk.nowFrom });
    [from, nowFrom] = [hunk.to, hunk.nowTo];
    const respelled = kept.filter((row) => before[row.from] !== now[row.nowFrom]);
    return hunk === end ? respelled : [...respelled, hunk];
  });
}

function rangesToWeigh(
  ranges: readonly ChangedLines[],
  placeOf: readonly (number | undefined)[],
): ChangedLines[] {
  const joined: ChangedLines[] = [];
  for (const next of ranges) {
    const last = joined.at(-1);
    const isJoined = last !== undefined && next.from < last.to;
    const range = isJoined ? Object.assign(last, { to: next.to, nowTo: next.nowTo }) : { ...next };
    for (; placeOf[range.to] === undefined; range.to += 1) range.nowTo += 1;
    if (!isJoined) joined.push(range);
  }
  return joined;
}

export type AcceptsLines = (at: number, lines: string, now: string) => boolean;

export interface MendedText {
  readonly forms: readonly NewForm[];
  readonly holdsAll: boolean;
}

function withoutLikeLines(text: readonly string[], forms: readonly NewForm[]): NewForm[] {
  const numbers = new Map<string, number>();
  const formAt = new Map<number, number>();
  for (const { from, to, now } of forms) {
    const form = JSON.stringify([text.slice(from, to), now]);
    const number = numbers.get(form) ?? numbers.size;
    numbers.set(form, number);
    for (let line = from; line < to; line += 1) formAt.set(line, number);
  }
  const formOf = new Map<string, number | undefined>();
  const inTwoForms = new Set<string>();
  for (const [at, line] of text.entries()) {
    if (!formOf.has(line)) formOf.set(line, formAt.get(at));
    else if (formOf.get(line) !== formAt.get(at) && signsOf([line]) !== '') inTwoForms.add(line);
  }
  return forms.filter(({ from, to }) => !text.slice(from, to).some((line) => inTwoForms.has(line)));
}

export function newFormsFor(
  text: string,
  before: string,
  now: string,
  accepts: AcceptsLines,
): MendedText {
  const lineEnd = documentBodyLineEnding(text);
  const isOpenAtEnd = !text.endsWith('\n');
  const inText = linesOf(isOpenAtEnd ? text + lineEnd : text);
  const inBefore = linesOf(before);
  const printed = linesOf(now);
  const inNow = linesOf(spellLineEndings(now, lineEnd));
  const ranges = rangesOf(inBefore, printed);
  const placeOf = placesIn(inText.map(keyOf), inBefore.map(keyOf));
  if (ranges === undefined || placeOf === undefined) return { forms: [], holdsAll: false };
  const isLiteral = literalLines(inText);
  const startOf = [0];
  for (const line of inText) startOf.push(startOf[startOf.length - 1] + line.length);
  const oldOf = ({ from, to }: NewForm): string[] => inText.slice(from, to);
  const parts: NewForm[] = [];
  let end = 0;
  for (const range of rangesToWeigh(ranges, placeOf)) {
    let above = range.from - 1;
    while (above >= 0 && placeOf[above] === undefined) above -= 1;
    const start = Math.max(end, (placeOf[above] ?? -1) + 1);
    end = placeOf[range.to] ?? inText.length;
    const next = inNow.slice(range.nowFrom, range.nowTo);
    const isOneSided = start === end || next.length === 0;
    const from = isOneSided ? Math.max(0, start - 1) : start;
    const part = { from, to: end, now: [...inText.slice(from, start), ...next] };
    if (oldOf(part).join('') !== part.now.join('')) parts.push(part);
  }
  const mendedWith = (mayHoldMore: boolean): MendedText => {
    const forms: NewForm[] = [];
    let holdsAll = true;
    for (const part of parts) {
      const { from, to, now } = part;
      const old = oldOf(part);
      const isTaken =
        old.length > 0 &&
        (signsOf(old) === signsOf(now) || (mayHoldMore && isOneLineWithMore(old, now))) &&
        pricesAsFormulasIn(now) <= pricesAsFormulasIn(old) &&
        !isLiteral.slice(from, to).includes(true) &&
        !now.some((line) => FENCE.test(line)) &&
        ![old, now].some(holdsHalfANote) &&
        accepts(startOf[from], old.join(''), now.join(''));
      holdsAll &&= isTaken;
      const last = forms.at(-1);
      if (isTaken && (last === undefined || last.to <= from)) forms.push(part);
      else if (isTaken && last !== undefined)
        forms.splice(-1, 1, { ...last, to, now: [...last.now, ...now.slice(last.to - from)] });
    }
    const own = withoutLikeLines(inText, forms);
    const last = own.at(-1);
    if (isOpenAtEnd && last?.to === inText.length)
      own.splice(-1, 1, { ...last, now: linesOf(last.now.join('').replace(/\r?\n$/, '')) });
    return { forms: own, holdsAll: holdsAll && own.length === forms.length };
  };
  const mended = mendedWith(true);
  const pageHoldsAll = holdsAllOf(inNow, linesOf(inNewForm(text, mended.forms)));
  return pageHoldsAll ? mended : mendedWith(false);
}
