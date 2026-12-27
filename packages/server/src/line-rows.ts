import type * as Y from 'yjs';
import { type LineRange, linesOf } from './line-forms.ts';
import { changesIn } from './written-text.ts';

const MOST_WORK = 200_000_000;
const WORK_OF_A_LINE = 50;

const BEFORE_THE_LOG = 0;

interface Line {
  readonly text: string;
  readonly row: number;
}

interface Lines extends Line {
  readonly rest: Lines | undefined;
}

export interface LineRows {
  readonly above: Lines | undefined;
  readonly below: Lines | undefined;
  readonly at: number;
  readonly work: number;
}

const TOO_MUCH_WORK: LineRows = { above: undefined, below: undefined, at: 0, work: Infinity };

const onTop = (lines: readonly Line[], below: Lines | undefined): Lines | undefined =>
  lines.reduceRight<Lines | undefined>((rest, { text, row }) => ({ text, row, rest }), below);

export function rowsBeforeTheLog(text: string): LineRows {
  const lines = linesOf(text).map((line) => ({ text: line, row: BEFORE_THE_LOG }));
  return {
    above: undefined,
    below: onTop(lines, undefined),
    at: 0,
    work: text.length + lines.length * WORK_OF_A_LINE,
  };
}

function openedAt(rows: LineRows, place: number): LineRows {
  let { above, below, at, work } = rows;
  for (; above !== undefined && place < at; work += WORK_OF_A_LINE) {
    at -= above.text.length;
    below = { text: above.text, row: above.row, rest: below };
    above = above.rest;
  }
  for (; below?.text.endsWith('\n') && place >= at + below.text.length; work += WORK_OF_A_LINE) {
    at += below.text.length;
    above = { text: below.text, row: below.row, rest: above };
    below = below.rest;
  }
  return { above, below, at, work };
}

function withoutLineEnd(line: string): string {
  if (!line.endsWith('\n')) return line;
  return line.slice(0, line.endsWith('\r\n') ? -2 : -1);
}

function withRows(before: readonly Line[], now: readonly string[], row: number): Line[] {
  const words = before.map(({ text }) => withoutLineEnd(text));
  const wordsNow = now.map(withoutLineEnd);
  const most = Math.min(words.length, wordsNow.length);
  let same = 0;
  while (same < most && words[same] === wordsNow[same]) same += 1;
  let sameBelow = 0;
  while (sameBelow < most - same && words.at(-1 - sameBelow) === wordsNow.at(-1 - sameBelow))
    sameBelow += 1;
  const between = before.slice(same, before.length - sameBelow).reverse();
  const known = Map.groupBy(between, ({ text }) => withoutLineEnd(text));
  const lineBefore = (at: number): Line | undefined => {
    if (at < same) return before[at];
    if (at >= now.length - sameBelow) return before[at - now.length + before.length];
    return known.get(wordsNow[at])?.pop();
  };
  return now.map((text, at) => ({ text, row: lineBefore(at)?.row ?? row }));
}

export function rowsAfterTextEvent(
  before: LineRows,
  { delta }: Y.YTextEvent,
  row: number,
): LineRows {
  let rows = before;
  let grown = 0;
  for (const { at, insert, deleted } of changesIn(delta)) {
    if (rows.work > MOST_WORK) return TOO_MUCH_WORK;
    const opened = openedAt(rows, at + grown);
    const from = at + grown - opened.at;
    grown += insert.length - deleted;
    const own: Line[] = [];
    let length = 0;
    let rest = opened.below;
    for (; rest !== undefined && length <= from + deleted; rest = rest.rest) {
      own.push(rest);
      length += rest.text.length;
    }
    const text = own.map((line) => line.text).join('');
    const now = text.slice(0, from) + insert + text.slice(from + deleted);
    const lines = withRows(own, linesOf(now), row);
    rows = {
      ...opened,
      below: onTop(lines, rest),
      work: opened.work + text.length + now.length + (own.length + lines.length) * WORK_OF_A_LINE,
    };
  }
  return rows;
}

export function changedSince({
  above,
  below,
  work,
}: LineRows): (row: number, lines: LineRange) => boolean {
  const rows: number[] = [];
  for (let left = above; left !== undefined; left = left.rest) rows.push(left.row);
  rows.reverse();
  for (let left = below; left !== undefined; left = left.rest) rows.push(left.row);
  return (row, lines) => work > MOST_WORK || rows.slice(...lines).some((last) => last > row);
}

export function blockId({ _item: item }: Y.XmlElement): string {
  return item === null ? '' : `${item.id.client}:${item.id.clock}`;
}
