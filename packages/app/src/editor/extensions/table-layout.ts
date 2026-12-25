import { t } from '@lingui/core/macro';
import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import './table-layout.css';

function setKeyboardScrollStop(wrapper: Element, reachable: boolean): void {
  if (wrapper.hasAttribute('tabindex') === reachable) return;
  const attributes = { tabindex: '0', role: 'group', 'aria-label': t`Table` };
  for (const [name, value] of Object.entries(attributes)) {
    if (reachable) wrapper.setAttribute(name, value);
    else wrapper.removeAttribute(name);
  }
}

function updateKeyboardScrollStops(wrappers: Iterable<Element>, editable: boolean): void {
  for (const wrapper of wrappers) {
    if (editable) setKeyboardScrollStop(wrapper, false);
    else if (wrapper.firstElementChild?.checkVisibility({ contentVisibilityAuto: true }))
      setKeyboardScrollStop(wrapper, wrapper.scrollWidth > wrapper.clientWidth);
  }
}

function tableLayoutPlugin(): Plugin {
  return new Plugin({
    view(view) {
      let frame: number | null = null;
      const observed = new Set<HTMLElement>();
      const run = () => {
        frame = null;
        if (observed.size === 0) return;
        updateKeyboardScrollStops(observed, view.editable);
        const prose = view.dom.getBoundingClientRect();
        const style = getComputedStyle(view.dom);
        const proseWidth =
          prose.width -
          Number.parseFloat(style.paddingLeft) -
          Number.parseFloat(style.paddingRight);
        if (proseWidth <= 0) return;
        const touch = matchMedia('(width < 40rem) and (pointer: coarse)').matches;
        const rem = Number.parseFloat(
          getComputedStyle(view.dom.ownerDocument.documentElement).fontSize,
        );
        const paneRect = pane?.getBoundingClientRect();
        const [first] = observed;
        const controlStyle = getComputedStyle(first);
        const controls =
          Number.parseFloat(controlStyle.getPropertyValue('--ok-table-bar-gap')) +
          Number.parseFloat(controlStyle.getPropertyValue('--ok-table-bar-thickness'));
        const rightGutter = paneRect
          ? paneRect.right - prose.right + Number.parseFloat(style.paddingRight)
          : 0;
        const limit =
          paneRect !== undefined
            ? Math.min(
                touch
                  ? Math.min(proseWidth, paneRect.width - 3 * rem)
                  : Math.max(proseWidth, paneRect.width - 7 * rem),
                Number.isFinite(controls) ? proseWidth + 2 * (rightGutter - controls) : Infinity,
              )
            : proseWidth;
        for (const wrapper of observed) {
          if (wrapper.parentElement !== view.dom) continue;
          const width = wrapper.getBoundingClientRect().width;
          if (width <= 0) continue;
          const firstCell = wrapper.querySelector<HTMLElement>('tr > :is(th, td)');
          const wideFirstColumn =
            firstCell !== null && firstCell.offsetWidth > wrapper.clientWidth / 2;
          const margin = `${width > proseWidth || width >= limit - 1 ? (proseWidth - width) / 2 : 0}px`;
          if (wrapper.style.getPropertyValue('--ok-table-margin') !== margin)
            wrapper.style.setProperty('--ok-table-margin', margin);
          wrapper.toggleAttribute('data-wide-first-column', wideFirstColumn);
        }
      };
      const schedule = () => {
        if (observed.size > 0 && frame === null) frame = requestAnimationFrame(run);
      };
      const observer = new ResizeObserver(() => reconcile());
      observer.observe(view.dom);
      const pane = view.dom.closest('.tiptap-editor');
      if (pane) observer.observe(pane);
      const wrappers = view.dom.getElementsByClassName('tableWrapper');
      const reconcile = () => {
        if (observed.size === 0 && !wrappers.item(0)) return;
        const live = new Set(view.dom.querySelectorAll<HTMLElement>('.tableWrapper'));
        for (const wrapper of observed) {
          if (!live.has(wrapper)) {
            observer.unobserve(wrapper);
            observed.delete(wrapper);
          }
        }
        for (const wrapper of live) {
          if (!observed.has(wrapper)) {
            observed.add(wrapper);
            observer.observe(wrapper);
          }
        }
        schedule();
      };
      reconcile();
      view.dom.addEventListener('contentvisibilityautostatechange', schedule, true);
      return {
        update: reconcile,
        destroy() {
          view.dom.removeEventListener('contentvisibilityautostatechange', schedule, true);
          observer.disconnect();
          if (frame !== null) cancelAnimationFrame(frame);
        },
      };
    },
  });
}

export const TableLayout = Extension.create({
  name: 'tableLayout',
  addProseMirrorPlugins: () => [tableLayoutPlugin()],
});
