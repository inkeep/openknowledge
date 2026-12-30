import { Fragment, type Node, type ResolvedPos, Slice } from '@tiptap/pm/model';
import { cellAround } from '@tiptap/pm/tables';

function isTouchedOnly(node: Node | null, open: number): boolean {
  return open === 1 && node?.type.name === 'heading' && node.content.size === 0;
}

export function withoutTouchedHeadings(slice: Slice): Slice {
  const { content, openStart, openEnd } = slice;
  const first = isTouchedOnly(content.firstChild, openStart) ? 1 : 0;
  const last = isTouchedOnly(content.lastChild, openEnd) ? 1 : 0;
  const rest = content.content.slice(first, content.childCount - last);
  if (first + last === 0 || rest.length === 0) return slice;
  return new Slice(Fragment.from(rest), first ? 0 : openStart, last ? 0 : openEnd);
}

export function standsAlone({ content, openEnd }: Slice, $at: ResolvedPos): boolean {
  const { parent, parentOffset } = $at;
  const [line, ...others] = content.content;
  const isLine = openEnd === 0 && line?.type.name === 'paragraph' && others.length === 0;
  const isInFrontOfWords = parent.isTextblock && parentOffset === 0 && parent.content.size > 0;
  return isLine && isInFrontOfWords && !parent.type.spec.code && cellAround($at) === null;
}

export function pieceFor($at: ResolvedPos, piece: Slice): Slice {
  const isToClose = piece.openStart > 0 && standsAlone(piece, $at);
  return isToClose ? new Slice(piece.content, 0, 0) : piece;
}
