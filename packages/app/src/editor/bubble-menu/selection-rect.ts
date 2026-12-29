import { type Editor, posToDOMRect } from '@tiptap/core';
import { CellSelection } from '@tiptap/pm/tables';

export function selectionRect({ view, state: { selection } }: Editor): DOMRect {
  if (!(selection instanceof CellSelection)) {
    return posToDOMRect(view, selection.from, selection.to);
  }
  const corners = [selection.$anchorCell, selection.$headCell]
    .map(({ pos }) => view.nodeDOM(pos))
    .filter((cell) => cell instanceof HTMLElement)
    .map((cell) => cell.getBoundingClientRect());
  const left = Math.min(...corners.map((corner) => corner.left));
  const top = Math.min(...corners.map((corner) => corner.top));
  const right = Math.max(...corners.map((corner) => corner.right));
  const bottom = Math.max(...corners.map((corner) => corner.bottom));
  return new DOMRect(left, top, right - left, bottom - top);
}
