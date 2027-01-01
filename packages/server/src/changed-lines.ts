import { documentBodyLineEnding, spellLineEndings } from '@inkeep/openknowledge-core';
import { calloutTypeOf, isProseAfterAmount } from '@inkeep/openknowledge-core/markdown';
import { inlineCodeEndScanner } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import {
  type ChangedLines,
  carriedOver,
  changedLines,
  EMPTY_TASK_LINE,
  inNewForm,
  type LineRange,
  linesOf,
  literalLines,
  type NewForm,
  placesIn,
} from './line-forms.ts';

const WORD = /\p{Lo}|(?:(?!\p{Lo})[\p{L}\p{M}\p{N}])+/gu;
function holdsHalfANote(lines: readonly string[]): boolean {
  let isOpen = false;
  let isHalf = false;
  let wasHalfBeforePercents: boolean | undefined;
  for (const [sign] of lines.join('').matchAll(/<!-->?|-->|%%/g)) {
    if (sign !== '%%') {
      isHalf ||= sign === '-->' && !isOpen;
      isOpen = isOpen ? !sign.endsWith('-->') : sign !== '-->';
    } else if (wasHalfBeforePercents !== undefined) {
      isHalf = wasHalfBeforePercents;
      isOpen = false;
      wasHalfBeforePercents = undefined;
    } else if (!isOpen) wasHalfBeforePercents = isHalf;
  }
  return isHalf || isOpen;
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

function withOneNameForType(line: string): string {
  const markers = markersOf(line);
  const typed = line.slice(markers.length);
  return markers + typed.replace(/^\[!(\w+)\]/, (_, authored) => `[!${calloutTypeOf(authored)}]`);
}

const comparable = (lines: readonly string[]): string[] =>
  lines
    .join('')
    .replace(/\]\((?:\\[\s\S]?|[^\\)])*(\)|$)/g, (target, end) => (end === '' ? target : ''))
    .replace(/&(?:#x?[0-9a-f]+|[a-z]+);|\\vert\b/gi, '')
    .split(/\r?\n|<br \/>/)
    .map(withOneNameForType);

const signsOf = (lines: readonly string[]): string => comparable(lines).map(signsOfLine).join('');

const wordsOf = (lines: readonly string[]): string[] =>
  comparable(lines).flatMap((line) => line.match(WORD) ?? []);

const countOf = (words: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
};

function wordsAdded(old: readonly string[], now: readonly string[]): string[] {
  const left = countOf(wordsOf(old));
  return wordsOf(now).filter((word) => {
    const count = left.get(word) ?? 0;
    left.set(word, count - 1);
    return count <= 0;
  });
}

function holdsAllOf(now: readonly string[], old: readonly string[]): boolean {
  const signs = [...signsOf(old)];
  let met = 0;
  for (const sign of signsOf(now)) if (sign === signs[met]) met += 1;
  return met === signs.length;
}

export const holdSameWords = (a: string, b: string): boolean =>
  signsOf(linesOf(a)) === signsOf(linesOf(b));

function withoutCode(text: string): string {
  const codeEndAt = inlineCodeEndScanner(text);
  let kept = '';
  let from = 0;
  for (const { 0: sign, index } of text.matchAll(/\\.|`/g)) {
    if (index < from || sign !== '`') continue;
    kept += text.slice(from, index);
    from = codeEndAt(index) ?? index + 1;
  }
  return kept + text.slice(from);
}

const pricesAsFormulasIn = (lines: readonly string[]): number =>
  Array.from(withoutCode(lines.join('')).matchAll(/\$\$([^$\n]+)\$\$/g)).filter(([, formula]) =>
    isProseAfterAmount(formula),
  ).length;

const isOneLineWithMore = (old: readonly string[], now: readonly string[]): boolean =>
  old.length === 1 &&
  now.length === 1 &&
  itemsOf(old[0]) === itemsOf(now[0]) &&
  /[\p{L}\p{N}]/u.test(signsOf(old)) &&
  holdsAllOf(now, old);

const BLOCKS_AROUND = String.raw`(?:[\s>]|[-*+]\s|\d+[.)]\s)*`;
const EMPTY_LINE_OF_TASK = new RegExp(String.raw`^(${BLOCKS_AROUND}\[[ xX]\] )&#x20;\r?\n[\s>]*`);
const EMPTY_LINE_OF_CALLOUT = new RegExp(
  String.raw`^(${BLOCKS_AROUND}\[![a-z]+\][^\n]*\n)[ \t>]*\r?\n`,
  'i',
);

const onlyEmptiesLineOfTask = (old: readonly string[], now: readonly string[]): boolean =>
  now.join('').replace(EMPTY_LINE_OF_TASK, '$1') === old.join('');

const onlyEmptiesCallout = (old: readonly string[], now: readonly string[]): boolean =>
  now.length < old.length && old.join('').replace(EMPTY_LINE_OF_CALLOUT, '$1') === now.join('');

function onlyRespellsCallout(old: readonly string[], now: readonly string[]): boolean {
  const [oldNamed, nowNamed] = [old, now].map((lines) => lines.map(withOneNameForType));
  return oldNamed.join('') === nowNamed.join('') || onlyEmptiesCallout(oldNamed, nowNamed);
}

const hasEmptyLineOfCallout = (lines: readonly string[], at: number): boolean =>
  at > 0 && EMPTY_LINE_OF_CALLOUT.test(lines.slice(at - 1, at + 1).join(''));

function withEmptyLineOfCalloutApart(
  before: readonly string[],
  now: readonly string[],
  hunk: ChangedLines,
): ChangedLines[] {
  const { from, to, nowFrom } = hunk;
  const isMixed =
    to > from + 1 && hasEmptyLineOfCallout(before, from) && !hasEmptyLineOfCallout(now, nowFrom);
  if (!isMixed) return [hunk];
  return [
    { from, to: from + 1, nowFrom, nowTo: nowFrom },
    { ...hunk, from: from + 1 },
  ];
}

function keysOf(lines: readonly string[]): string[] {
  const keys = lines.map((line) => signsOf([line]));
  return lines.map((line, at) => keys[at] || `${line.trim()}\n${keys[at + 1] ?? ''}`);
}

const rowsOf = ({ from, to, nowFrom }: ChangedLines): ChangedLines[] =>
  Array.from({ length: to - from }, (_, row) => ({
    from: from + row,
    to: from + row + 1,
    nowFrom: nowFrom + row,
    nowTo: nowFrom + row + 1,
  }));

function rangesOf(before: readonly string[], now: readonly string[]): ChangedLines[] | undefined {
  const hunks = changedLines(keysOf(before), keysOf(now))?.flatMap((hunk) =>
    withEmptyLineOfCalloutApart(before, now, hunk),
  );
  if (hunks === undefined) return undefined;
  const linesOfRow = (row: ChangedLines): [string[], string[]] => [
    [before[row.from]],
    [now[row.nowFrom]],
  ];
  const differs = ({ from, nowFrom }: ChangedLines): boolean =>
    before[from] !== now[nowFrom] &&
    !(EMPTY_TASK_LINE.test(before[from]) && before[from].replace(' &#x20;', ' ') === now[nowFrom]);
  let [from, nowFrom] = [0, 0];
  const end = { from: before.length, to: before.length, nowFrom: now.length, nowTo: now.length };
  return [...hunks, end].flatMap((hunk) => {
    const kept = rowsOf({ from, to: hunk.from, nowFrom, nowTo: hunk.nowFrom });
    [from, nowFrom] = [hunk.to, hunk.nowTo];
    const changed = hunk.to - hunk.from === hunk.nowTo - hunk.nowFrom ? rowsOf(hunk) : [];
    const isRowByRow =
      changed.length > 0 &&
      changed.every((row) => !differs(row) || isOneLineWithMore(...linesOfRow(row)));
    const respelled = kept.filter(differs);
    if (hunk === end) return respelled;
    return [...respelled, ...(isRowByRow ? changed.filter(differs) : [hunk])];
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

export interface LinePlaces {
  readonly inText: LineRange;
  readonly ofPage: LineRange;
}

export type AcceptsLines = (
  at: number,
  lines: string,
  now: string,
  places: LinePlaces,
) => boolean | string;

interface Part {
  readonly form: NewForm;
  readonly ofPage: LineRange;
}

export interface MendedText {
  readonly forms: readonly NewForm[];
  readonly holdsAll: boolean;
}

function withoutDoubledWords(
  text: readonly string[],
  page: readonly string[],
  parts: readonly Part[],
): readonly Part[] {
  const added = new Map(
    parts.map((part) => {
      const { from, to, now } = part.form;
      return [part, wordsAdded(text.slice(from, to), now)];
    }),
  );
  const more = [...added.values()].flat();
  if (more.length === 0) return parts;
  const [inText, onPage] = [countOf(wordsOf(text)), countOf(wordsOf(page))];
  const doubled = new Set<string>();
  for (const [word, count] of countOf(more))
    if ((inText.get(word) ?? 0) + count > (onPage.get(word) ?? 0)) doubled.add(word);
  return parts.filter((part) => !added.get(part)?.some((word) => doubled.has(word)));
}

const holdsSigns = (line: string): boolean => signsOf([line]) !== '';

function onlyAddsEmptyLines(text: readonly string[], { from, to, now }: NewForm): boolean {
  const old = text.slice(from, to);
  return (
    now.length > old.length && now.filter(holdsSigns).join('') === old.filter(holdsSigns).join('')
  );
}

function withoutLikeLines(text: readonly string[], forms: readonly NewForm[]): NewForm[] {
  const rewriting = new Set(
    forms.filter(
      (form) =>
        !onlyAddsEmptyLines(text, form) &&
        !onlyRespellsCallout(text.slice(form.from, form.to), form.now),
    ),
  );
  const numbers = new Map<string, number>();
  const formAt = new Map<number, number>();
  for (const { from, to, now } of rewriting) {
    const form = JSON.stringify([text.slice(from, to), now]);
    const number = numbers.get(form) ?? numbers.size;
    numbers.set(form, number);
    for (let line = from; line < to; line += 1) formAt.set(line, number);
  }
  const formOf = new Map<string, number | undefined>();
  const inTwoForms = new Set<string>();
  for (const [at, line] of text.entries()) {
    if (!formOf.has(line)) formOf.set(line, formAt.get(at));
    else if (formOf.get(line) !== formAt.get(at) && holdsSigns(line)) inTwoForms.add(line);
  }
  return forms.filter(
    (form) =>
      !rewriting.has(form) || !text.slice(form.from, form.to).some((line) => inTwoForms.has(line)),
  );
}

const rowsOfForm = (form: NewForm): readonly NewForm[] =>
  form.now.length === form.to - form.from
    ? form.now.map((line, row) => ({
        from: form.from + row,
        to: form.from + row + 1,
        now: [line],
      }))
    : [form];

const withoutLastBreak = (lines: string): string => lines.replace(/\r?\n$/, '');

const withOpenEnd = (forms: readonly NewForm[], text: readonly string[]): NewForm[] =>
  forms.map((form) =>
    form.to === text.length ? { ...form, now: linesOf(withoutLastBreak(form.now.join(''))) } : form,
  );

function formsBetween(before: string, now: string): readonly NewForm[] {
  const inNow = linesOf(now);
  const hunks = changedLines(linesOf(before), inNow) ?? [];
  return hunks.flatMap(({ from, to, nowFrom, nowTo }) =>
    rowsOfForm({ from, to, now: inNow.slice(nowFrom, nowTo) }),
  );
}

export function respelledLines(text: string, then: string, now: string): readonly NewForm[] {
  const lineEnd = documentBodyLineEnding(text);
  const isOpenAtEnd = !text.endsWith('\n');
  const closed = isOpenAtEnd ? text + lineEnd : text;
  const [before, after] = [then, now].map((printed) => spellLineEndings(printed, lineEnd));
  const forms = formsBetween(before, after);
  if (forms.length === 0) return forms;
  const standing = carriedOver(forms, before, closed)?.standing ?? [];
  return isOpenAtEnd ? withOpenEnd(standing, linesOf(closed)) : standing;
}

export function newFormsFor(
  text: string,
  before: string,
  now: string,
  accepts: AcceptsLines,
  respelled: readonly NewForm[] = [],
): MendedText | undefined {
  const lineEnd = documentBodyLineEnding(text);
  const isOpenAtEnd = !text.endsWith('\n');
  const inText = linesOf(isOpenAtEnd ? text + lineEnd : text);
  const inBefore = linesOf(before);
  const printed = linesOf(now);
  const inNow = linesOf(spellLineEndings(now, lineEnd));
  const ranges = rangesOf(inBefore, printed);
  const placeOf = placesIn(keysOf(inText), keysOf(inBefore));
  if (ranges === undefined || placeOf === undefined) return undefined;
  const isLiteral = literalLines(inText);
  const startOf = [0];
  for (const line of inText) startOf.push(startOf[startOf.length - 1] + line.length);
  const oldOf = ({ from, to }: NewForm): string[] => inText.slice(from, to);
  const parts: (Part & { readonly start: number })[] = [];
  let end = 0;
  for (const range of rangesToWeigh(ranges, placeOf)) {
    let above = range.from - 1;
    while (above >= 0 && placeOf[above] === undefined) above -= 1;
    let start = Math.max(end, (placeOf[above] ?? -1) + 1);
    end = placeOf[range.to] ?? inText.length;
    let to = end;
    let { nowFrom, nowTo } = range;
    for (; start < to && nowFrom < nowTo && inText[start] === inNow[nowFrom]; start += 1)
      nowFrom += 1;
    for (; start < to && nowFrom < nowTo && inText[to - 1] === inNow[nowTo - 1]; to -= 1)
      nowTo -= 1;
    const ofPage: LineRange = [nowFrom, nowTo];
    const next = inNow.slice(...ofPage);
    const isOneSided = start === to || next.length === 0;
    const from = isOneSided ? Math.max(0, start - 1) : start;
    const form = { from, to, now: [...inText.slice(from, start), ...next] };
    if (oldOf(form).join('') !== form.now.join('')) parts.push({ form, ofPage, start });
  }
  const weighed = parts.map((part): { isWhole: boolean; forms: readonly Part[] } => {
    const { from, to, now } = part.form;
    const old = oldOf(part.form);
    const own = respelled.filter((lines) => part.start <= lines.from && lines.to <= to);
    const ownParts = own.map((form) => ({ form, ofPage: part.ofPage }));
    const inPart = own.map((lines) => ({
      from: lines.from - from,
      to: lines.to - from,
      now: lines.now,
    }));
    const withOwn = inNewForm(old.join(''), inPart);
    if (own.length > 0 && withoutLastBreak(withOwn) === withoutLastBreak(now.join('')))
      return { isWhole: true, forms: ownParts };
    const accepted =
      old.length > 0 &&
      (signsOf(old) === signsOf(now) || isOneLineWithMore(old, now)) &&
      pricesAsFormulasIn(now) <= pricesAsFormulasIn(old) &&
      !isLiteral.slice(from, to).includes(true) &&
      (onlyEmptiesLineOfTask(old, now) || !literalLines(now).includes(true)) &&
      ![old, now].some(holdsHalfANote) &&
      (onlyEmptiesCallout(old, now) ||
        accepts(startOf[from], old.join(''), now.join(''), {
          inText: [from, to],
          ofPage: part.ofPage,
        }));
    if (accepted === false) return { isWhole: false, forms: ownParts };
    if (accepted === true) return { isWhole: true, forms: [part] };
    return { isWhole: false, forms: [{ ...part, form: { from, to, now: linesOf(accepted) } }] };
  });
  const taken = weighed.flatMap(({ forms }) => forms);
  const once = withoutDoubledWords(inText, inNow, taken);
  const joined: NewForm[] = [];
  for (const { form } of once) {
    const last = joined.at(-1);
    if (last === undefined || last.to <= form.from) joined.push(form);
    else {
      const now = [...last.now, ...form.now.slice(last.to - form.from)];
      joined.splice(-1, 1, { from: last.from, to: form.to, now });
    }
  }
  const forms = withoutLikeLines(inText, joined);
  const holdsAll =
    weighed.every(({ isWhole }) => isWhole) &&
    once.length === taken.length &&
    forms.length === joined.length;
  return { forms: isOpenAtEnd ? withOpenEnd(forms, inText) : forms, holdsAll };
}
