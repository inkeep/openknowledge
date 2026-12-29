import { openSearchPanel, searchPanelOpen } from '@codemirror/search';
import type { EditorView } from '@codemirror/view';
import { type RefObject, useEffect } from 'react';
import { captureFocusReturn, deepActiveElement } from '@/lib/focus-return';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { isEditableShortcutTarget, matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { canTakeFocus } from './editor-destination-focus';

export function useTextFileFind(viewRef: RefObject<EditorView | null>) {
  useEffect(() => {
    let restore: ReturnType<typeof captureFocusReturn> = null;
    function returnOnceClosed() {
      const view = viewRef.current;
      if (view && !searchPanelOpen(view.state)) restore?.();
    }
    function find(event: KeyboardEvent) {
      const view = viewRef.current;
      if (event.target === view?.contentDOM) {
        restore = null;
        return;
      }
      if (
        event.defaultPrevented ||
        event.shiftKey ||
        !matchesKeyboardShortcut(event, 'find') ||
        isNativeImeCompositionKey(event)
      )
        return;
      if (
        !view?.dom.closest('[data-editor-pane-focused]') ||
        !canTakeFocus(view.contentDOM) ||
        isEditableShortcutTarget(deepActiveElement()) ||
        isOverlayLayerOpen()
      )
        return;
      event.preventDefault();
      restore = captureFocusReturn();
      openSearchPanel(view);
      const panel = view.dom.querySelector('.cm-search');
      panel?.addEventListener('keydown', returnOnceClosed);
      panel?.addEventListener('click', returnOnceClosed);
    }
    document.addEventListener('keydown', find);
    return () => document.removeEventListener('keydown', find);
  }, [viewRef]);
}
