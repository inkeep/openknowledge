import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from '@/editor/document-scrollports';
import { revealEditorTarget } from '@/editor/reveal-editor-target';
import {
  claimScrollerForNavigation,
  registerLandingScrollOwner,
} from '@/editor/scroll-restore-coordination';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { editorHoldsDocument, getEditorPath } from './doc-context';

const FOOTNOTE_HREF_RE = /^#fn(?:ref)?-/;

function missedDefinitionScrollTop(pane: Element, definition: HTMLElement): number | undefined {
  if (pane.clientHeight === 0 || definition.getClientRects().length === 0) return;
  const paneTop = pane.getBoundingClientRect().top + pane.clientTop;
  const definitionTop = definition.getBoundingClientRect().top;
  const style = getComputedStyle(pane);
  const visibleTop = paneTop + (Number.parseFloat(style.scrollPaddingTop) || 0);
  const visibleBottom =
    paneTop + pane.clientHeight - (Number.parseFloat(style.scrollPaddingBottom) || 0);
  if (Math.round(definitionTop - visibleTop) >= 0 && definitionTop < visibleBottom) return;
  const margin = Number.parseFloat(getComputedStyle(definition).scrollMarginTop);
  return Math.floor(pane.scrollTop + definitionTop - visibleTop - margin);
}

function scrollToDefinition(pane: Element, top: number): unknown {
  return pane.scrollTo({ top, behavior: smoothScrollBehavior() });
}

function scrollFinished(
  scroll: unknown,
  pane: Element,
  definition: HTMLElement,
  signal: AbortSignal,
): Promise<unknown> {
  if (scroll instanceof Promise) return scroll;
  if (missedDefinitionScrollTop(pane, definition) === undefined) return Promise.resolve();
  return new Promise((resolve) => {
    pane.addEventListener('scrollend', resolve, { once: true, signal });
  });
}

export const FootnoteAnchorScroll = Extension.create({
  name: 'footnoteAnchorScroll',

  addProseMirrorPlugins() {
    const editor = this.editor;
    let cancelPending: (() => void) | undefined;
    let followedCitation: HTMLElement | null = null;
    return [
      new Plugin({
        view: () => ({ destroy: () => cancelPending?.() }),
        props: {
          handleDOMEvents: {
            click(view, event) {
              const target = event.target;
              if (!(target instanceof Element)) return false;
              const anchor = target.closest('a[href^="#fn"]');
              if (!(anchor instanceof HTMLAnchorElement)) return false;
              const href = anchor.getAttribute('href') ?? '';
              if (!FOOTNOTE_HREF_RE.test(href)) return false;
              cancelPending?.();
              event.preventDefault();
              const doc = view.dom.ownerDocument;
              const forward = href.startsWith('#fn-');
              const targetId = href.slice(1);
              const selector = `#${CSS.escape(targetId)}`;
              if (forward) followedCitation = anchor.closest<HTMLElement>('[data-footnote-ref]');
              const cameFrom = followedCitation?.id === targetId ? followedCitation : null;
              if (cameFrom) revealEditorTarget(cameFrom, view.dom);
              const definition = cameFrom?.checkVisibility()
                ? cameFrom
                : view.dom.querySelector<HTMLElement>(selector);
              if (!definition) return true;
              const pane = forward ? view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR) : null;
              const documentPath = pane ? getEditorPath(editor) : null;
              const claimedPath = editorHoldsDocument(editor) ? documentPath : null;
              if (claimedPath && !claimScrollerForNavigation(claimedPath, 'footnote')) return true;
              revealEditorTarget(definition, view.dom);
              const result: unknown = definition.scrollIntoView({
                behavior: smoothScrollBehavior(),
                block: 'start',
              });
              if (!pane) return true;

              const route = currentRoute();
              const attempt = new AbortController();
              const pendingDiagramHeights = new Map<Element, number>();
              let correctedTop: number | undefined;
              let correctedFrom: number | undefined;
              let diagramLayoutChanged = false;
              const cancel = () => {
                if (cancelPending !== cancel) return;
                cancelPending = undefined;
                attempt.abort();
                diagramObserver.disconnect();
                unsubscribeRoute();
                owner?.release();
              };
              const isCurrent = () =>
                currentRoute() === route &&
                getEditorPath(editor) === documentPath &&
                view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR) === pane &&
                view.dom.querySelector(selector) === definition;
              const precedesDefinition = (diagram: Element) =>
                view.dom.contains(diagram) &&
                Boolean(
                  diagram.compareDocumentPosition(definition) & Node.DOCUMENT_POSITION_FOLLOWING,
                );
              const settle = () => {
                if (attempt.signal.aborted) return;
                if (!isCurrent()) {
                  cancel();
                  return;
                }
                for (const [diagram, previousHeight] of pendingDiagramHeights) {
                  const precedes = precedesDefinition(diagram);
                  if (precedes && diagram.classList.contains('mermaid-rendering')) continue;
                  pendingDiagramHeights.delete(diagram);
                  if (
                    precedes &&
                    diagram.matches('.mermaid-ready, .mermaid-error') &&
                    diagram.getBoundingClientRect().height !== previousHeight
                  ) {
                    diagramLayoutChanged = true;
                  }
                }
                if (pendingDiagramHeights.size > 0) return;
                const correctionTop = diagramLayoutChanged
                  ? missedDefinitionScrollTop(pane, definition)
                  : undefined;
                cancel();
                if (correctionTop !== undefined) scrollToDefinition(pane, correctionTop);
              };
              const diagramObserver = new MutationObserver(settle);
              cancelPending = cancel;
              const unsubscribeRoute = subscribeRoute(cancel);
              const owner = claimedPath
                ? registerLandingScrollOwner(claimedPath, {
                    yieldsToNavigation: true,
                    yieldsToNewLanding: true,
                    supersede: cancel,
                  })
                : undefined;
              const options = { signal: attempt.signal, capture: true, passive: true };
              const onInput = (input: Event) => {
                if (input.isTrusted) cancel();
              };
              for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown', 'click']) {
                doc.addEventListener(type, onInput, options);
              }
              const arrive = () => {
                if (attempt.signal.aborted) return;
                if (!isCurrent()) {
                  cancel();
                  return;
                }
                const missedTop = missedDefinitionScrollTop(pane, definition);
                if (
                  missedTop !== undefined &&
                  (missedTop !== correctedTop || pane.scrollTop !== correctedFrom)
                ) {
                  correctedTop = missedTop;
                  correctedFrom = pane.scrollTop;
                  follow(scrollToDefinition(pane, missedTop));
                  return;
                }
                for (const diagram of view.dom.querySelectorAll(
                  '.mermaid-rendering[data-component-type="mermaid"]',
                )) {
                  if (precedesDefinition(diagram)) {
                    pendingDiagramHeights.set(diagram, diagram.getBoundingClientRect().height);
                  }
                }
                if (pendingDiagramHeights.size === 0) {
                  cancel();
                  return;
                }
                diagramObserver.observe(view.dom, {
                  subtree: true,
                  childList: true,
                  attributeFilter: ['class'],
                });
              };
              const follow = (scroll: unknown) => {
                void scrollFinished(scroll, pane, definition, attempt.signal).then(arrive, cancel);
              };
              follow(result);
              return true;
            },
          },
        },
      }),
    ];
  },
});
