import { autoUpdate, computePosition, offset } from '@floating-ui/dom';
import type { Editor } from '@tiptap/core';
import { ReactRenderer } from '@tiptap/react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { insidePane } from '../suggestion-menu/suggestion-menu';
import { MentionCorrectionMenu } from './MentionCorrectionMenu';

const ANCHOR_GAP_PX = 4;

export interface MentionCorrection {
  readonly close: () => void;
}

let current: MentionCorrection | null = null;

registerBrainScopeReset(() => current?.close());

interface ViewportPoint {
  readonly x: number;
  readonly y: number;
}

function lineFragmentAt(anchor: HTMLElement, point: ViewportPoint): number {
  const fragment = Array.from(anchor.getClientRects()).findIndex(
    (rect) =>
      point.x >= rect.left &&
      point.x <= rect.right &&
      point.y >= rect.top &&
      point.y <= rect.bottom,
  );
  return Math.max(fragment, 0);
}

function lineFragmentRect(anchor: HTMLElement, fragment: number): DOMRect {
  const fragments = anchor.getClientRects();
  return fragments.item(Math.min(fragment, fragments.length - 1)) ?? anchor.getBoundingClientRect();
}

export function openMentionCorrection({
  editor,
  anchor,
  openedAt,
  position,
}: {
  editor: Editor;
  anchor: HTMLElement;
  openedAt: ViewportPoint;
  position: () => number | undefined;
}): MentionCorrection {
  current?.close();
  const fragment = lineFragmentAt(anchor, openedAt);
  const popup = document.createElement('div');
  popup.className = 'fixed top-0 left-0 z-70 w-max';
  popup.dataset.suggestionPopup = 'mention-correction';
  popup.dataset.suggestionClipped = '';
  document.body.append(popup);
  const reference = {
    getBoundingClientRect: () => lineFragmentRect(anchor, fragment),
    contextElement: anchor,
  };
  const middleware = [offset(ANCHOR_GAP_PX), ...insidePane(editor)];
  const place = async () => {
    const { x, y } = await computePosition(reference, popup, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware,
    });
    Object.assign(popup.style, { left: `${x}px`, top: `${y}px` });
  };
  let open = true;
  const finish = (refocus: boolean) => {
    if (!open) return;
    open = false;
    if (current === handle) current = null;
    stopPositioning();
    document.removeEventListener('pointerdown', closeOutside, true);
    popup.removeEventListener('focusout', closeOnFocusLeaving);
    renderer.destroy();
    popup.remove();
    if (refocus && !editor.isDestroyed) editor.commands.focus();
  };
  const choose = (userId: string) => {
    const at = position();
    const node = at === undefined ? null : editor.state.doc.nodeAt(at);
    finish(false);
    if (at === undefined || node?.type.name !== 'userMention' || editor.isDestroyed) return;
    editor
      .chain()
      .focus()
      .command(({ tr }) => {
        tr.setNodeMarkup(at, undefined, { ...node.attrs, userId });
        return true;
      })
      .run();
  };
  const renderer = new ReactRenderer(MentionCorrectionMenu, {
    editor,
    props: { onChoose: choose, onClose: () => finish(true) },
  });
  popup.append(renderer.element);
  const stopPositioning = autoUpdate(reference, popup, () => void place());
  requestAnimationFrame(() => {
    if (open) popup.querySelector<HTMLElement>('[role="combobox"]')?.focus();
  });
  const closeOutside = (event: PointerEvent) => {
    if (
      event.target instanceof Node &&
      (popup.contains(event.target) || anchor.contains(event.target))
    )
      return;
    finish(false);
  };
  const closeOnFocusLeaving = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && popup.contains(event.relatedTarget)) return;
    if (event.relatedTarget === null && !document.hasFocus()) return;
    finish(false);
  };
  document.addEventListener('pointerdown', closeOutside, true);
  popup.addEventListener('focusout', closeOnFocusLeaving);
  const handle: MentionCorrection = { close: () => finish(false) };
  current = handle;
  return handle;
}
