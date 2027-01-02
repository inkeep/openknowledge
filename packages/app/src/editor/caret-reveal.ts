import { mark } from '@/lib/perf';
import { getVisibleEditorForDoc } from './active-editor';
import { DOCUMENT_SCROLL_HOST_SELECTOR, FULL_PAGE_CM_SCROLLPORTS } from './document-scrollports';
import { getFullPageCmEntryForDoc } from './full-page-cm-views';
import type { EditorSurface } from './selection-stats';
import {
  type ScrollportBand,
  scrollportBandAboveBars,
  scrollportVisibleBand,
} from './utils/editor-visible-region';
import { getEditorView } from './utils/get-editor-view';

export const CARET_REVEAL_GAP_PX = 28;

interface CaretBox {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
}

export interface CaretRevealTarget {
  caretTop: number;
  caretBottom: number;
  caretLeft: number;
  scrollport: HTMLElement;
  sidewaysPort: Element;
}

interface CaretCoordsSource {
  coordsAtPos(pos: number, side?: -1): CaretBox | null;
}

function safeCaretCoords(
  documentPath: string,
  surface: EditorSurface,
  view: CaretCoordsSource,
  pos: number,
): CaretBox | null {
  try {
    const caret = view.coordsAtPos(pos);
    const besideHiddenMarker = caret !== null && caret.bottom <= caret.top;
    return besideHiddenMarker ? view.coordsAtPos(pos, -1) : caret;
  } catch (err) {
    mark('ok/caret-reveal/coords-failed', {
      documentPath,
      surface,
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function scrollportFor(from: Element, selector: string): HTMLElement | null {
  const scrollport = from.closest(selector);
  return scrollport instanceof HTMLElement ? scrollport : null;
}

function targetFrom(
  caret: CaretBox | null,
  from: Element,
  selector: string,
): CaretRevealTarget | null {
  if (caret === null) return null;
  const scrollport = scrollportFor(from, selector);
  if (scrollport === null) return null;
  const { top: caretTop, bottom: caretBottom, left: caretLeft } = caret;
  const sidewaysPort = from.matches('.cm-scroller') ? from : scrollport;
  return { caretTop, caretBottom, caretLeft, scrollport, sidewaysPort };
}

function caretInFieldOnPage(page: HTMLElement): CaretBox | null {
  const field = document.activeElement;
  const selection = document.getSelection();
  if (
    field === page ||
    !page.contains(field) ||
    !field?.matches('[contenteditable]:not([contenteditable="false"])') ||
    !selection?.rangeCount
  )
    return null;
  const range = selection.getRangeAt(0);
  const caret = range.getBoundingClientRect();
  if (caret.bottom > caret.top) return caret;
  const { startContainer } = range;
  return startContainer instanceof Element ? startContainer.getBoundingClientRect() : null;
}

export function __caretRevealTargetFor(
  documentPath: string,
  surface: EditorSurface,
): CaretRevealTarget | null {
  switch (surface) {
    case 'wysiwyg': {
      const editor = getVisibleEditorForDoc(documentPath);
      if (!editor) return null;
      const view = getEditorView(editor);
      if (!view) return null;
      const caret =
        caretInFieldOnPage(view.dom) ??
        safeCaretCoords(documentPath, surface, view, view.state.selection.head);
      return targetFrom(caret, view.dom, DOCUMENT_SCROLL_HOST_SELECTOR);
    }
    case 'source': {
      const entry = getFullPageCmEntryForDoc(documentPath);
      if (!entry) return null;
      const { view, host } = entry;
      const caret = safeCaretCoords(documentPath, surface, view, view.state.selection.main.head);
      return targetFrom(caret, view.scrollDOM, FULL_PAGE_CM_SCROLLPORTS[host]);
    }
    case 'frontmatter':
      return null;
  }
}

export function isEditingIn(area: HTMLElement): boolean {
  const focused = document.activeElement;
  return focused instanceof HTMLElement && focused.isContentEditable && area.contains(focused);
}

export function isWritingIn(area: HTMLElement): boolean {
  return isEditingIn(area) && document.getSelection()?.isCollapsed === true;
}

function bandFor(
  { scrollport, caretTop, caretBottom }: CaretRevealTarget,
  { top, bottom }: ScrollportBand,
): ScrollportBand {
  const roomForTheLine = bottom - top >= caretBottom - caretTop;
  return { top, bottom: roomForTheLine ? bottom : scrollport.getBoundingClientRect().bottom };
}

function isWithin(target: CaretRevealTarget, band: ScrollportBand): boolean {
  const { top, bottom } = bandFor(target, band);
  const middle = (target.caretTop + target.caretBottom) / 2;
  return middle >= top && middle <= bottom;
}

export function caretPlaceIsInSight(documentPath: string, surface: EditorSurface): boolean {
  const target = __caretRevealTargetFor(documentPath, surface);
  if (target === null || !isWithin(target, scrollportVisibleBand(target.scrollport))) return false;
  const { left, right } = target.sidewaysPort.getBoundingClientRect();
  return target.caretLeft >= left && target.caretLeft <= right;
}

function writtenLineIsWithin(
  documentPath: string,
  surface: EditorSurface,
  bandOf: (scrollport: Element) => ScrollportBand,
): boolean {
  const target = __caretRevealTargetFor(documentPath, surface);
  return (
    target !== null && isWritingIn(target.scrollport) && isWithin(target, bandOf(target.scrollport))
  );
}

export function caretIsInView(documentPath: string, surface: EditorSurface): boolean {
  return writtenLineIsWithin(documentPath, surface, scrollportVisibleBand);
}

export function caretIsInScrollport(documentPath: string, surface: EditorSurface): boolean {
  return writtenLineIsWithin(documentPath, surface, scrollportBandAboveBars);
}

export function scrollTopShowingCaret(
  documentPath: string,
  surface: EditorSurface,
  scrollTop: number,
): number {
  const target = __caretRevealTargetFor(documentPath, surface);
  if (!target || !isWritingIn(target.scrollport)) return scrollTop;
  const { scrollport, caretTop, caretBottom } = target;
  const { top, bottom } = bandFor(target, scrollportVisibleBand(scrollport));
  if (bottom - top < caretBottom - caretTop) return scrollTop;
  const shift = scrollport.scrollTop - scrollTop;
  const below = Math.ceil(caretBottom + shift - bottom);
  const above = Math.ceil(top - caretTop - shift);
  if (below > 0) return scrollTop + below;
  return above > 0 ? scrollTop - above : scrollTop;
}

export function keepCaretInView({
  documentPath,
  surface,
  wasVisible,
}: {
  documentPath: string;
  surface: EditorSurface;
  wasVisible: boolean;
}): void {
  const scrollport = wasVisible && __caretRevealTargetFor(documentPath, surface)?.scrollport;
  if (scrollport)
    scrollport.scrollTop = scrollTopShowingCaret(documentPath, surface, scrollport.scrollTop);
}

export function revealCaretAboveComposerCard({
  documentPath,
  surface,
  card,
}: {
  documentPath: string;
  surface: EditorSurface;
  card: HTMLElement;
}): void {
  const cardBox = card.getBoundingClientRect();
  if (cardBox.height === 0) return;
  const target = __caretRevealTargetFor(documentPath, surface);
  if (target === null) return;
  const port = target.scrollport.getBoundingClientRect();
  if (port.height === 0) return;
  const occlusionTop = Math.min(cardBox.top, port.bottom);
  const overlap = target.caretBottom - (occlusionTop - CARET_REVEAL_GAP_PX);
  if (overlap <= 0) return;
  target.scrollport.scrollTop += overlap;
}
