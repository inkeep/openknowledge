import {
  type Command,
  commands as coreCommands,
  Extension,
  getNodeType,
  isNodeActive,
} from '@tiptap/core';
import { NodeRange } from '@tiptap/pm/model';
import { type EditorState, TextSelection } from '@tiptap/pm/state';
import { findWrapping, liftTarget } from '@tiptap/pm/transform';

export function withSelection(state: EditorState, from: number, to: number): EditorState {
  const { doc } = state;
  const selection = TextSelection.between(doc.resolve(from), doc.resolve(to));
  return Object.create(state, { selection: { value: selection } });
}

export function selectedLines(state: EditorState, takesEmptyLine = true): EditorState | null {
  const { $from, $to, empty } = state.selection;
  const { nodeAfter } = $from;
  if (nodeAfter?.type.name === 'list' && $from.pos + nodeAfter.nodeSize === $to.pos)
    return withSelection(state, $from.pos, $to.pos);

  const startsAtLineEnd = $from.parent.content.size > 0 && $from.pos === $from.end();
  const isEmptyLineTaken = takesEmptyLine && $to.parent.content.size === 0;
  const endsAtLineStart = !isEmptyLineTaken && $to.pos === $to.start();
  if (empty || (!startsAtLineEnd && !endsAtLineStart)) return state;
  const from = startsAtLineEnd ? $from.after() : $from.pos;
  const to = endsAtLineStart ? $to.before() : $to.pos;
  if (from === to) return withSelection(state, $from.pos, $from.pos);
  const lines = withSelection(state, from, to);
  return lines.selection.from < from || lines.selection.to > to ? null : lines;
}

export function onlySelectedLines(state: EditorState): EditorState | null {
  const { selection } = state;
  const isOneText = selection instanceof TextSelection && selection.ranges.length === 1;
  return isOneText ? selectedLines(state, false) : state;
}

const onSelectedLines =
  <Args extends unknown[]>(command: (...args: Args) => Command) =>
  (...args: Args): Command =>
  ({ chain, state, tr }) => {
    const { selection } = state;
    const lines = onlySelectedLines(state);
    if (!lines) return false;
    if (lines === state)
      return chain()
        .command(command(...args))
        .run();
    const { from, to } = lines.selection;
    const stepsBefore = tr.mapping.maps.length;
    return chain()
      .setTextSelection({ from, to })
      .command(command(...args))
      .command(() => {
        tr.setSelection(selection.map(tr.doc, tr.mapping.slice(stepsBefore)));
        return true;
      })
      .run();
  };

const toggleWrap: typeof coreCommands.toggleWrap =
  (typeOrName, attributes) =>
  ({ dispatch, state, tr }) => {
    const type = getNodeType(typeOrName, state.schema);
    const { $from, $to } = state.selection;
    if (isNodeActive(state, type, attributes)) {
      const inside = $from.blockRange($to, (node) => node.type === type);
      const target = inside && liftTarget(inside);
      if (!inside || target === null) return false;
      if (dispatch) tr.lift(inside, target).scrollIntoView();
      return true;
    }
    let range = $from.blockRange($to);
    while (range && /^list(Item)?$/.test(range.parent.type.name))
      range = new NodeRange(range.$from, range.$to, range.depth - 1);
    const wrapping = range && findWrapping(range, type, attributes);
    if (!range || !wrapping) return false;
    if (dispatch) tr.wrap(range, wrapping).scrollIntoView();
    return true;
  };

export const BlockKindsOfSelectedLines = Extension.create({
  name: 'blockKindsOfSelectedLines',

  addCommands() {
    return {
      setNode: onSelectedLines(coreCommands.setNode),
      toggleNode: onSelectedLines(coreCommands.toggleNode),
      toggleWrap: onSelectedLines(toggleWrap),
    };
  },
});
