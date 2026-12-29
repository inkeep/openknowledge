import { type EditorState, PluginKey } from '@tiptap/pm/state';
import type { CollaborationCursorState } from './collaboration-cursor-overlay';

export const collaborationCursorOverlayKey = new PluginKey<CollaborationCursorState>(
  'collaborationCursorOverlay',
);

export function isAloneOnPage(state: EditorState): boolean {
  const awareness = collaborationCursorOverlayKey.getState(state)?.awareness;
  return !awareness || [...awareness.getStates().keys()].every((id) => id === awareness.clientID);
}
