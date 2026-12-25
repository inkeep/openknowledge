import { diffArrays } from 'diff';

const MOST_CHANGED_LINES = 3_000;

export interface ChangedLines {
  from: number;
  to: number;
  nowFrom: number;
  nowTo: number;
}

export const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function changedLines(
  before: readonly string[],
  now: readonly string[],
): ChangedLines[] | undefined {
  const changes = diffArrays([...before], [...now], { maxEditLength: MOST_CHANGED_LINES });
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

export function carriedOver(
  forms: readonly NewForm[],
  before: string,
  text: string,
): readonly NewForm[] {
  if (before === text) return forms;
  const placeOf = placesIn(linesOf(text), linesOf(before));
  return forms.flatMap(({ from, to, now }) => {
    const start = placeOf?.[from];
    const end = now.length > to - from ? to + 1 : to;
    const isWhole =
      start !== undefined &&
      placeOf?.slice(from, end).every((place, line) => place === start + line);
    return isWhole ? [{ from: start, to: start + to - from, now }] : [];
  });
}

export function inNewForm(text: string, forms: readonly NewForm[]): string {
  const lines = linesOf(text);
  const parts: string[] = [];
  let written = 0;
  for (const { from, to, now } of forms) {
    parts.push(...lines.slice(written, from), ...now);
    written = to;
  }
  return [...parts, ...lines.slice(written)].join('');
}
