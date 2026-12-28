import type { Editor } from '@tiptap/core';
import type { Locator } from 'vitest/browser';
import { EDITOR_BUBBLE_MENU_KEY } from './bubble-menu-key';

export function placedByTiptap(editor: Editor, toolbar: Locator): Promise<DOMRect> {
  const bar = toolbar.element().closest('[data-testid="bubble-menu-bar"]');
  if (!(bar instanceof HTMLElement)) throw new Error('The toolbar is not an HTML element');
  const { promise, resolve } = Promise.withResolvers<DOMRect>();
  const placed = new MutationObserver(() => {
    if (bar.style.width !== 'max-content') return;
    placed.disconnect();
    resolve(bar.getBoundingClientRect());
  });
  bar.style.width = `${bar.offsetWidth}px`;
  placed.observe(bar, { attributes: true, attributeFilter: ['style'] });
  editor.view.dispatch(editor.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'updatePosition'));
  return promise;
}
