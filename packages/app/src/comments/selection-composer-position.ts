import { posToDOMRect } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import {
  docPosRegionAnchor,
  editorCollisionBoundary,
  SELECTION_SURFACE_GAP_PX,
  TOUCH_SELECTION_GAP_PX,
} from '@/editor/utils/editor-visible-region';
import { getEditorView } from '@/editor/utils/get-editor-view';
import type { SelectedSpan } from './selected-span';

export function commentComposerReferenceRect(selection: DOMRect, menu: DOMRect | null): DOMRect {
  if (
    menu === null ||
    menu.width === 0 ||
    menu.height === 0 ||
    menu.left >= selection.right ||
    menu.right <= selection.left ||
    menu.top < selection.top ||
    menu.top > selection.bottom + TOUCH_SELECTION_GAP_PX + SELECTION_SURFACE_GAP_PX ||
    menu.bottom <= selection.bottom
  ) {
    return selection;
  }

  return new DOMRect(selection.left, selection.top, selection.width, menu.bottom - selection.top);
}

function shownFormattingBar(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[data-testid="bubble-menu-bar"]')].find(
    (element) =>
      element.getBoundingClientRect().width > 0 &&
      getComputedStyle(element).visibility !== 'hidden',
  );
}

// precedent #floating-ui-positioning
function selectionPlacement(editor: Editor, { from, to }: SelectedSpan) {
  const { measure, collisionBoundary } = editorCollisionBoundary(
    editor,
    docPosRegionAnchor(editor, from),
  );
  return {
    anchor: {
      contextElement: getEditorView(editor)?.dom,
      getBoundingClientRect: () => {
        try {
          measure();
          return commentComposerReferenceRect(
            posToDOMRect(editor.view, from, to),
            shownFormattingBar()?.getBoundingClientRect() ?? null,
          );
        } catch {
          return new DOMRect();
        }
      },
    },
    collisionBoundary,
  };
}

export function useSelectionPlacement(editor: Editor, span: SelectedSpan) {
  const { from, to } = span;
  const [placement, setPlacement] = useState(() => selectionPlacement(editor, span));
  useEffect(() => {
    const formattingBar = shownFormattingBar();
    if (!formattingBar) return;
    const placeAgain = new MutationObserver(() =>
      setPlacement(selectionPlacement(editor, { from, to })),
    );
    placeAgain.observe(formattingBar, { attributes: true, attributeFilter: ['style', 'class'] });
    return () => placeAgain.disconnect();
  }, [editor, from, to]);
  return placement;
}
