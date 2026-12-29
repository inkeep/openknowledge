import { Fragment, type Node, Slice } from '@tiptap/pm/model';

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
