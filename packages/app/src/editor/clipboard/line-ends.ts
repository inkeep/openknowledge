import { Fragment, Slice } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { isCodeTextblock } from '../literal-text-context.ts';
import { hasTextOnLine } from './html-flavor.ts';

export interface LineEnds {
  readonly before: '' | '\n';
  readonly behind: '' | '\n';
}

const NO_LINE_ENDS: LineEnds = { before: '', behind: '' };

function textAtEdge({ content }: Slice, depth: number, edge: 'firstChild' | 'lastChild'): string {
  let node = content[edge];
  for (let level = depth; level > 0 && node && !isCodeTextblock(node); level -= 1) {
    node = node[edge];
  }
  return node?.text ?? '';
}

export function partAtLineEnds(slice: Slice): { piece: Slice; ends: LineEnds } {
  const { content, openStart, openEnd } = slice;
  const [before = ''] = /^[\r\n]+/.exec(textAtEdge(slice, openStart, 'firstChild')) ?? [];
  const [behind = ''] = /[\r\n]+$/.exec(textAtEdge(slice, openEnd, 'lastChild')) ?? [];
  const from = openStart + before.length;
  const to = content.size - openEnd - behind.length;
  if (before + behind === '' || from >= to) return { piece: slice, ends: NO_LINE_ENDS };
  return {
    piece: new Slice(content.cut(from, to), openStart, openEnd),
    ends: { before: before && '\n', behind: behind && '\n' },
  };
}

export function lineEndsForPlace({ selection }: EditorState, ends: LineEnds): LineEnds {
  if (!ends.before && !ends.behind) return ends;
  const next = selection.$to.nodeAfter;
  const isBeforeWord =
    next !== null && next.type.name !== 'hardBreak' && !/^\s/.test(next.text ?? '');
  return {
    before: hasTextOnLine(selection.$from, 'before') ? ends.before : '',
    behind: isBeforeWord ? ends.behind : '',
  };
}

function withLineEndAt(
  content: Fragment,
  depth: number,
  edge: 'firstChild' | 'lastChild',
): Fragment {
  const child = content[edge];
  if (!child) return content;
  if (depth === 0) {
    const lineEnd = Fragment.from(child.type.schema.text('\n'));
    return edge === 'firstChild' ? lineEnd.append(content) : content.append(lineEnd);
  }
  const index = edge === 'firstChild' ? 0 : content.childCount - 1;
  return content.replaceChild(index, child.copy(withLineEndAt(child.content, depth - 1, edge)));
}

export function withLineEnds(slice: Slice, { before, behind }: LineEnds): Slice {
  if (!before && !behind) return slice;
  const { openStart, openEnd } = slice;
  const started = before ? withLineEndAt(slice.content, openStart, 'firstChild') : slice.content;
  const content = behind ? withLineEndAt(started, openEnd, 'lastChild') : started;
  return new Slice(content, openStart, openEnd);
}
