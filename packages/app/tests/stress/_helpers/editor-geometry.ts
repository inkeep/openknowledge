export function caretVisibleIn(element: Element) {
  const selection = window.getSelection();
  if (!selection?.isCollapsed || !element.contains(selection.anchorNode)) return false;
  const viewport = window.visualViewport;
  if (!viewport) throw new Error('No visual viewport');
  const box = selection.getRangeAt(0).getBoundingClientRect();
  return [box.top + 1, box.bottom - 1].every(
    (y) =>
      y >= viewport.offsetTop &&
      y <= viewport.offsetTop + viewport.height &&
      element.contains(document.elementFromPoint(box.x, y)),
  );
}

export const editorSelectors = {
  scrollSelector: '[data-testid="editor-scroll-container"]',
  wrapperSelector: '.ProseMirror:not(.composer-prosemirror) .ok-chunk-wrapper',
};

export async function stableReadingPlace({ scrollSelector }: typeof editorSelectors) {
  const read = () => {
    const scroller = [...document.querySelectorAll<HTMLElement>(scrollSelector)].find((element) =>
      element.checkVisibility({ visibilityProperty: true }),
    );
    if (scroller === undefined) return null;
    const view = scroller.getBoundingClientRect();
    for (const below of [1, 12, 40]) {
      const caret = document.caretPositionFromPoint(view.left + view.width / 2, view.top + below);
      const at = caret?.offsetNode;
      const shown = (at instanceof Element ? at : at?.parentElement)?.closest(
        'p, h1, h2, h3, .cm-line',
      );
      const block = shown?.textContent?.match(/\w+ ?\d+/)?.[0];
      if (shown && block !== undefined && scroller.contains(shown))
        return { block, top: Math.round(shown.getBoundingClientRect().top - view.top) };
    }
    return null;
  };
  const before = read();
  for (let frame = 0; frame < 10; frame += 1) await new Promise(requestAnimationFrame);
  const after = read();
  return JSON.stringify(before) === JSON.stringify(after) ? after : null;
}

export async function scrollBlockToTop({
  marker,
  scrollSelector,
  wrapperSelector,
}: typeof editorSelectors & { marker: string }) {
  const scroller = Array.from(document.querySelectorAll<HTMLElement>(scrollSelector)).find(
    (el) => el.getClientRects().length > 0,
  );
  if (!scroller) throw new Error('scrollWysiwygBlockToTop: no visible scroll container');
  const findWrapper = (): HTMLElement | undefined =>
    Array.from(document.querySelectorAll<HTMLElement>(wrapperSelector)).find((w) =>
      w.textContent?.includes(marker),
    );
  if (!findWrapper()) throw new Error(`scrollWysiwygBlockToTop: block "${marker}" not in the DOM`);
  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
    });

  const REQUIRED_STABLE_FRAMES = 5;
  const MAX_FRAMES = 90;
  let delta = Number.POSITIVE_INFINITY;
  let stableFrames = 0;
  for (let i = 0; i < MAX_FRAMES; i++) {
    const wrapper = findWrapper();
    if (!wrapper) break;
    const readableTop = scroller.getBoundingClientRect().top;
    delta = wrapper.getBoundingClientRect().top - readableTop;
    const painted = (wrapper.firstElementChild?.getBoundingClientRect().height ?? 0) > 0;
    if (Math.abs(delta) <= 2 && painted) {
      stableFrames += 1;
      if (stableFrames >= REQUIRED_STABLE_FRAMES) break;
    } else {
      stableFrames = 0;
      if (Math.abs(delta) > 2) scroller.scrollTop += delta;
    }
    await nextFrame();
  }
  return delta;
}
