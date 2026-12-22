import type { Selection } from '@tiptap/pm/state';

export interface SelectedSpan {
  from: number;
  to: number;
}

export function selectedSpan(selection: Selection): SelectedSpan {
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (const range of selection.ranges) {
    if (range.$from.pos < from) from = range.$from.pos;
    if (range.$to.pos > to) to = range.$to.pos;
  }
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    return { from: selection.from, to: selection.to };
  }
  return { from, to };
}

export function selectedRanges(selection: Selection): SelectedSpan[] {
  return selection.ranges.map(({ $from, $to }) => ({ from: $from.pos, to: $to.pos }));
}

export function sameSpans(a: readonly SelectedSpan[], b: readonly SelectedSpan[]): boolean {
  return (
    a.length === b.length &&
    a.every((span, index) => span.from === b[index].from && span.to === b[index].to)
  );
}
