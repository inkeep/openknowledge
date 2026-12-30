import { type EditorState, PluginKey } from '@tiptap/pm/state';
import type { CollaborationCursorState } from './collaboration-cursor-overlay';
import { mayBeOpenElsewhere } from './human-presence-activity';
import { readRelativePosition } from './peer-relative-position';
import { toAbsolutePosition, ySyncPositions } from './ysync-positions';

export const collaborationCursorOverlayKey = new PluginKey<CollaborationCursorState>(
  'collaborationCursorOverlay',
);

export function isAloneOnPage(state: EditorState): boolean {
  const page = collaborationCursorOverlayKey.getState(state);
  if (!page) return true;
  const { awareness, documentPath } = page;
  return (
    [...awareness.getStates().keys()].every((id) => id === awareness.clientID) &&
    !mayBeOpenElsewhere(documentPath)
  );
}

export function isSomebodyElseIn(state: EditorState, from: number, to: number): boolean {
  const awareness = collaborationCursorOverlayKey.getState(state)?.awareness;
  const sync = ySyncPositions(state);
  if (!awareness || !sync) return false;
  return [...awareness.getStates()].some(([id, { cursor }]) => {
    const head = id === awareness.clientID ? null : readRelativePosition(cursor?.head);
    const endOfItsText = head && readRelativePosition({ type: head.type, assoc: head.assoc });
    return [head, endOfItsText].some((place) => {
      const pos = place && toAbsolutePosition(sync, place);
      return pos !== null && from < pos && pos < to;
    });
  });
}
