import { type EditorState, PluginKey } from '@tiptap/pm/state';
import type { CollaborationCursorState } from './collaboration-cursor-overlay';
import { mayBeOpenElsewhere } from './human-presence-activity';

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
