import { createCodeFenceTracker } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import { diffArrays } from 'diff';

export const EMPTY_TASK_LINE = /^([ \t>]*(?:[-+*]|\d{1,9}[.)])[ \t]+\[)([ xX])\]([ \t]*| &#x20;)$/m;

const MOST_CHANGED_LINES = 3_000;

export interface ChangedLines {
  from: number;
  to: number;
  nowFrom: number;
  nowTo: number;
}

export type LineRange = readonly [from: number, to: number];

export const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function changedLines(
  before: readonly string[],
  now: readonly string[],
  maxEditLength = MOST_CHANGED_LINES,
): ChangedLines[] | undefined {
  const changes = diffArrays([...before], [...now], { maxEditLength });
  if (changes === undefined) return undefined;
  const ranges: ChangedLines[] = [];
  let line = 0;
  let nowLine = 0;
  for (const { count, added, removed } of changes) {
    const next = { line: line + (added ? 0 : count), nowLine: nowLine + (removed ? 0 : count) };
    if (added || removed) {
      const last = ranges.at(-1);
      if (last?.to === line && last.nowTo === nowLine)
        Object.assign(last, { to: next.line, nowTo: next.nowLine });
      else ranges.push({ from: line, to: next.line, nowFrom: nowLine, nowTo: next.nowLine });
    }
    line = next.line;
    nowLine = next.nowLine;
  }
  return ranges;
}

export const rowsOf = ({ from, to, nowFrom }: ChangedLines): ChangedLines[] =>
  Array.from({ length: to - from }, (_, row) => ({
    from: from + row,
    to: from + row + 1,
    nowFrom: nowFrom + row,
    nowTo: nowFrom + row + 1,
  }));

export const rowByRow = (change: ChangedLines): ChangedLines[] =>
  change.to - change.from === change.nowTo - change.nowFrom ? rowsOf(change) : [change];

export function placesIn(
  text: readonly string[],
  before: readonly string[],
): (number | undefined)[] | undefined {
  const made = changedLines(before, text);
  if (made === undefined) return undefined;
  const placeOf: (number | undefined)[] = [];
  let shift = 0;
  for (const { from, to, nowTo } of made) {
    while (placeOf.length < from) placeOf.push(placeOf.length + shift);
    while (placeOf.length < to) placeOf.push(undefined);
    shift = nowTo - to;
  }
  while (placeOf.length <= before.length) placeOf.push(placeOf.length + shift);
  return placeOf;
}

export interface NewForm {
  readonly from: number;
  readonly to: number;
  readonly now: readonly string[];
}

const isWritten = (line: string): boolean => line.trim() !== '';

const linesBeside = (lines: readonly string[], from: number, to: number): string =>
  JSON.stringify([
    lines.slice(0, from).findLast(isWritten)?.trim(),
    lines.slice(to).find(isWritten)?.trim(),
  ]);

const FORMULA_SIGN = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*\$\$\s*$/;

export function literalLines(lines: readonly string[]): boolean[] {
  const isInCode = createCodeFenceTracker();
  let formulaColumn: number | undefined;
  return lines.map((line) => {
    if (isInCode(line.replace(/\n$/, ''))) return true;
    const words = line.search(/[^\s>]/);
    if (formulaColumn !== undefined && words !== -1 && words < formulaColumn)
      formulaColumn = undefined;
    const isInside = formulaColumn !== undefined;
    const isSign = FORMULA_SIGN.test(line);
    if (isSign) formulaColumn = isInside ? undefined : line.indexOf('$$');
    return isInside || isSign;
  });
}

export interface CarriedForms {
  readonly standing: readonly NewForm[];
  readonly ended: ReadonlySet<NewForm>;
}

export function carriedOver(
  forms: readonly NewForm[],
  before: string,
  text: string,
  endedBefore: ReadonlySet<NewForm> = new Set(),
): CarriedForms | undefined {
  if (before === text || forms.length === 0) return { standing: forms, ended: new Set() };
  const [inBefore, inText] = [linesOf(before), linesOf(text)];
  const placeOf = placesIn(inText, inBefore);
  if (placeOf === undefined) return undefined;
  const isLiteral = literalLines(inText);
  const standing: NewForm[] = [];
  const ended = new Set<NewForm>();
  for (const form of forms) {
    const { from, to, now } = form;
    const start = placeOf[from];
    const end = now.length === to - from ? to : to + 1;
    const isWhole =
      start !== undefined &&
      placeOf.slice(from, end).every((place, line) => place === start + line) &&
      !isLiteral.slice(start, start + to - from).includes(true) &&
      (!endedBefore.has(form) ||
        linesBeside(inText, start, start + to - from) === linesBeside(inBefore, from, to));
    if (isWhole) standing.push({ from: start, to: start + to - from, now });
    else ended.add(form);
  }
  return { standing, ended };
}

export function inNewForm(text: string, forms: readonly NewForm[]): string {
  const lines = linesOf(text);
  const parts: string[] = [];
  let written = 0;
  for (const { from, to, now } of forms) {
    for (let i = written; i < from; i++) parts.push(lines[i]);
    for (const line of now) parts.push(line);
    written = to;
  }
  for (let i = written; i < lines.length; i++) parts.push(lines[i]);
  return parts.join('');
}

export interface Respelling {
  readonly source: string;
  readonly forms: readonly NewForm[];
}

export interface Respelled {
  readonly text: string;
  readonly ended: ReadonlySet<NewForm>;
}

export function inNewSpelling(
  text: string,
  steps: readonly Respelling[],
  endedBefore?: ReadonlySet<NewForm>,
): Respelled | undefined {
  const ended = new Set<NewForm>();
  let respelled = text;
  for (const { source, forms } of steps) {
    const carried = carriedOver(forms, source, respelled, endedBefore);
    if (carried === undefined) return undefined;
    respelled = inNewForm(respelled, carried.standing);
    for (const form of carried.ended) ended.add(form);
  }
  return { text: respelled, ended };
}
