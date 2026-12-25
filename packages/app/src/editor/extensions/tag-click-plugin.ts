import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { pageEvent } from '@/lib/page-event';

export const { emit: dispatchTagClickEvent, subscribe: subscribeToTagClicks } =
  pageEvent<string>('ok:tag-click');

function findTagAnchor(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  return target.closest<HTMLElement>('a[data-tag]');
}

export const TagClickPlugin = Extension.create({
  name: 'tagClick',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            click(_view, event) {
              const anchor = findTagAnchor(event.target);
              if (!anchor) return false;
              const value = anchor.getAttribute('data-tag');
              if (!value) return false;

              event.preventDefault();
              event.stopPropagation();
              dispatchTagClickEvent(value);
              return true;
            },
          },
        },
      }),
    ];
  },
});
