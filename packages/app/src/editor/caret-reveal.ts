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

export interface CaretRevealTarget {
  caretTop: number;
  caretBottom: number;
  scrollport: HTMLElement;
}

interface CaretCoordsSource {
  coordsAtPos(pos: number, side?: -1): { top: number; bottom: number } | null;
}

function safeCaretCoords(
  documentPath: string,
  surface: EditorSurface,
  view: CaretCoordsSource,
  pos: number,
): { top: number; bottom: number } | null {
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
  caret: { top: number; bottom: number } | null,
  from: Element,
  selector: string,
): CaretRevealTarget | null {
  if (caret === null) return null;
  const scrollport = scrollportFor(from, selector);
  return scrollport === null
    ? null
    : { caretTop: caret.top, caretBottom: caret.bottom, scrollport };
}

function caretInFieldOnPage(page: HTMLElement): { top: number; bottom: number } | null {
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

export function isWritingIn(area: HTMLElement): boolean {
  const focused = document.activeElement;
  return (
    focused instanceof HTMLElement &&
    focused.isContentEditable &&
    area.contains(focused) &&
    document.getSelection()?.isCollapsed === true
  );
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
  return target !== null && isWithin(target, scrollportVisibleBand(target.scrollport));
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

export function keepCaretInView({
  documentPath,
  surface,
  wasVisible,
}: {
  documentPath: string;
  surface: EditorSurface;
  wasVisible: boolean;
}): void {
  if (!wasVisible) return;
  const target = __caretRevealTargetFor(documentPath, surface);
  if (!target || !isWritingIn(target.scrollport)) return;
  const { scrollport, caretTop, caretBottom } = target;
  const { top, bottom } = bandFor(target, scrollportVisibleBand(scrollport));
  if (bottom - top < caretBottom - caretTop) return;
  if (caretBottom > bottom) scrollport.scrollTop += Math.ceil(caretBottom - bottom);
  else if (caretTop < top) scrollport.scrollTop -= Math.ceil(top - caretTop);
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
