import { EditorView } from '@codemirror/view';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { getCollector } from '../lib/perf/collector';
import type { PerfMark } from '../lib/perf/types';
import { getEditorForDoc, registerEditor, unregisterEditor } from './active-editor';
import { publishAskComposerHeight } from './ask-composer-inset';
import {
  __caretRevealTargetFor,
  CARET_REVEAL_GAP_PX,
  caretIsInScrollport,
  caretPlaceIsInSight,
  keepCaretInView,
  revealCaretAboveComposerCard,
} from './caret-reveal';
import {
  DOCUMENT_SCROLL_HOST_CLASS,
  FULL_PAGE_CM_HOST_SELECTORS,
  type FullPageCmHost,
} from './document-scrollports';
import {
  getFullPageCmEntryForDoc,
  registerFullPageCmView,
  unregisterFullPageCmView,
} from './full-page-cm-views';

const DOC_NAME = 'caret-reveal-doc';

const CARET_BOTTOM = 620;
const LINE_HEIGHT = 18;
const RESTING_SCROLL_TOP = 1000;
const SELECTION_HEAD = 41;
const PORT_BOTTOM_BELOW_THE_CARD = 2000;
const COORDS_FAILED_MARK = 'ok/caret-reveal/coords-failed';
const WYSIWYG_COORDS_THROW_MESSAGE = 'no position for the given offset';
const SOURCE_COORDS_THROW_MESSAGE = `Invalid position ${SELECTION_HEAD} in document of length 0`;

function rectAt(bottom: number): { top: number; bottom: number; left: number; right: number } {
  return { top: bottom - LINE_HEIGHT, bottom, left: 0, right: 0 };
}

let fixture: HTMLElement;

function cardAt(top: number): HTMLElement {
  const card = document.createElement('div');
  Object.assign(card.style, {
    position: 'fixed',
    top: `${top}px`,
    width: '100px',
    height: '120px',
  });
  fixture.append(card);
  return card;
}

function scrollport(height: number): HTMLElement {
  const port = document.createElement('div');
  Object.assign(port.style, {
    height: `${height}px`,
    width: '120px',
    overflow: 'auto',
    overflowAnchor: 'none',
  });
  return port;
}

function mountCmHost(
  host: FullPageCmHost,
  portBottom = PORT_BOTTOM_BELOW_THE_CARD,
): { outer: HTMLElement; scroller: HTMLElement } {
  const outer = scrollport(portBottom);
  outer.className = DOCUMENT_SCROLL_HOST_CLASS;
  const selector = FULL_PAGE_CM_HOST_SELECTORS[host];
  const hostEl = document.createElement('div');
  if (selector.startsWith('[')) hostEl.setAttribute(selector.slice(1, -1), '');
  else hostEl.className = selector.slice(1);
  hostEl.style.minHeight = `${portBottom + 2000}px`;
  const scroller = scrollport(portBottom);
  scroller.className = 'cm-scroller';
  const content = document.createElement('div');
  content.style.height = `${portBottom + 2000}px`;
  scroller.append(content);
  hostEl.append(scroller);
  outer.append(hostEl);
  fixture.append(outer);
  return { outer, scroller };
}

function mountWysiwygHost({ laidOut = true } = {}): { dom: HTMLElement } {
  const outer = scrollport(PORT_BOTTOM_BELOW_THE_CARD);
  outer.className = DOCUMENT_SCROLL_HOST_CLASS;
  const dom = document.createElement('div');
  dom.className = 'ProseMirror';
  dom.textContent = 'Caret source';
  dom.hidden = !laidOut;
  outer.append(dom);
  fixture.append(outer);
  return { dom };
}

function cmViewStub(scroller: HTMLElement, caretBottom: number | null | 'throws'): EditorView {
  return {
    scrollDOM: scroller,
    state: { selection: { main: { head: SELECTION_HEAD } } },
    coordsAtPos: (pos: number) => {
      if (caretBottom === 'throws') throw new RangeError(SOURCE_COORDS_THROW_MESSAGE);
      return caretBottom === null || pos !== SELECTION_HEAD ? null : rectAt(caretBottom);
    },
  } as unknown as EditorView;
}

function tiptapEditorStub(dom: HTMLElement, caretBottom: number | 'throws'): Editor {
  return {
    isDestroyed: false,
    editorView: {
      dom,
      state: { selection: { head: SELECTION_HEAD } },
      coordsAtPos: (pos: number) => {
        if (caretBottom === 'throws') throw new RangeError(WYSIWYG_COORDS_THROW_MESSAGE);
        return pos === SELECTION_HEAD ? rectAt(caretBottom) : null;
      },
    },
  } as unknown as Editor;
}

function markNamed(name: string): PerfMark | undefined {
  return getCollector()
    ?.marks.toArray()
    .find((m) => m.name === name);
}

beforeEach(() => {
  fixture = document.createElement('div');
  Object.assign(fixture.style, { position: 'fixed', top: '0', left: '0' });
  document.body.append(fixture);
  getCollector()?.reset();
});

afterEach(() => {
  const entry = getFullPageCmEntryForDoc(DOC_NAME);
  if (entry) unregisterFullPageCmView(DOC_NAME, entry.view);
  const editor = getEditorForDoc(DOC_NAME);
  if (editor) unregisterEditor(DOC_NAME, editor);
  publishAskComposerHeight(null);
  fixture.remove();
});

describe('__caretRevealTargetFor resolves a caret source and a scrollport for every surface the composer paints over', () => {
  test('wysiwyg resolves nothing from a CodeMirror registered for the same document', () => {
    const { scroller } = mountCmHost('mermaidDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, CARET_BOTTOM), 'mermaidDocEditor');

    expect(
      __caretRevealTargetFor(DOC_NAME, 'wysiwyg'),
      'a mermaid doc in diagram mode reports the wysiwyg surface while its only registered view is ' +
        'a CodeMirror. There is no caret in diagram mode, so the reveal must resolve nothing rather ' +
        'than reach across surfaces',
    ).toBeNull();
  });

  test('resolves nothing for a destroyed TipTap editor still sitting in the registry', () => {
    const { dom } = mountWysiwygHost();
    registerEditor(DOC_NAME, {
      ...tiptapEditorStub(dom, CARET_BOTTOM),
      isDestroyed: true,
    } as unknown as Editor);

    expect(
      __caretRevealTargetFor(DOC_NAME, 'wysiwyg'),
      'a recycled editor outlives its registry entry, and reading coordinates off a destroyed ' +
        'ProseMirror view is what this gate exists to prevent',
    ).toBeNull();
  });

  test('resolves nothing for a registered TipTap editor that paints no layout box', () => {
    const { dom } = mountWysiwygHost({ laidOut: false });
    registerEditor(DOC_NAME, tiptapEditorStub(dom, CARET_BOTTOM));

    expect(
      __caretRevealTargetFor(DOC_NAME, 'wysiwyg'),
      'a ProseMirror still in the registry and still in the document, but superseded so it lays ' +
        'out no box, reports caret coordinates against a viewport it no longer occupies. ' +
        'Scrolling a live scrollport by that overlap moves the surface the user IS looking at to ' +
        'chase a caret nobody can see',
    ).toBeNull();

    dom.hidden = false;

    expect(
      __caretRevealTargetFor(DOC_NAME, 'wysiwyg')?.caretBottom,
      'the same editor, registry entry and scrollport must resolve once the host paints a box, ' +
        'or the assertion above would hold for some reason other than the absent layout',
    ).toBe(CARET_BOTTOM);
  });

  test('resolves nothing while the TipTap editor has not mounted its ProseMirror view', () => {
    mountWysiwygHost();
    registerEditor(DOC_NAME, { isDestroyed: false } as unknown as Editor);

    expect(
      __caretRevealTargetFor(DOC_NAME, 'wysiwyg'),
      'TipTap exposes no `editorView` until ProseMirror mounts, and the reveal runs from a ' +
        'requestAnimationFrame that can land inside that window',
    ).toBeNull();
  });

  test('resolves nothing for a document with no registered view on either registry', () => {
    mountCmHost('textDocEditor');
    mountWysiwygHost();

    expect(__caretRevealTargetFor(DOC_NAME, 'source')).toBeNull();
    expect(__caretRevealTargetFor(DOC_NAME, 'wysiwyg')).toBeNull();
  });

  test('resolves nothing when the view cannot report caret coordinates', () => {
    const { scroller } = mountCmHost('textDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, null), 'textDocEditor');

    expect(__caretRevealTargetFor(DOC_NAME, 'source')).toBeNull();
  });

  test('resolves nothing, and does not throw, when a coordsAtPos read throws', () => {
    const { dom } = mountWysiwygHost();
    registerEditor(DOC_NAME, tiptapEditorStub(dom, 'throws'));

    expect(
      () => __caretRevealTargetFor(DOC_NAME, 'wysiwyg'),
      'ProseMirror `coordsAtPos` throws rather than returning null for an unmapped position, and ' +
        'this runs inside a requestAnimationFrame where an escaping throw is unhandled',
    ).not.toThrow();
    expect(__caretRevealTargetFor(DOC_NAME, 'wysiwyg')).toBeNull();
    expect(
      markNamed(COORDS_FAILED_MARK)?.properties,
      'swallowing the throw is what keeps the frame alive, so this mark is the only trace the ' +
        'degradation leaves. Without it a caret that has silently stopped revealing reads exactly ' +
        'like one that never needed revealing, and a trace naming neither the document nor the ' +
        'arm it failed on cannot separate this ProseMirror read from the three CodeMirror hosts ' +
        'the same mark also covers',
    ).toEqual({
      documentPath: DOC_NAME,
      surface: 'wysiwyg',
      message: WYSIWYG_COORDS_THROW_MESSAGE,
    });

    getCollector()?.reset();
    registerEditor(DOC_NAME, tiptapEditorStub(dom, CARET_BOTTOM));

    expect(__caretRevealTargetFor(DOC_NAME, 'wysiwyg')?.caretBottom).toBe(CARET_BOTTOM);
    expect(
      markNamed(COORDS_FAILED_MARK),
      'a read that resolves must leave the mark absent, or the assertion above would also hold ' +
        'for a build that marks unconditionally',
    ).toBeUndefined();
  });

  test('resolves nothing, and does not throw, when a source mode coordsAtPos read throws', () => {
    const { scroller } = mountCmHost('textDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, 'throws'), 'textDocEditor');

    expect(
      () => __caretRevealTargetFor(DOC_NAME, 'source'),
      'CodeMirror `coordsAtPos` reaches `state.doc.lineAt(pos)` once the view resolves a ' +
        'non-empty rect, and `lineAt` throws a RangeError for a position past the document ' +
        'length rather than returning null. This arm runs from the same requestAnimationFrame ' +
        'as the wysiwyg one, where an escaping throw is unhandled',
    ).not.toThrow();
    expect(__caretRevealTargetFor(DOC_NAME, 'source')).toBeNull();
    expect(
      markNamed(COORDS_FAILED_MARK)?.properties,
      'both arms reach this one catch, so the surface the mark records is the only thing that ' +
        'tells a CodeMirror failure apart from a ProseMirror one. Naming the wrong arm here still ' +
        'typechecks, and it sends triage to a view type that never ran',
    ).toEqual({
      documentPath: DOC_NAME,
      surface: 'source',
      message: SOURCE_COORDS_THROW_MESSAGE,
    });
  });
});

describe('revealCaretAboveComposerCard scrolls exactly the overlap the card creates', () => {
  test('scrolls a buried caret line clear of the card', () => {
    const { scroller } = mountCmHost('textDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, CARET_BOTTOM), 'textDocEditor');
    scroller.scrollTop = RESTING_SCROLL_TOP;
    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);
    const cardTop = CARET_BOTTOM - 10;

    revealCaretAboveComposerCard({
      documentPath: DOC_NAME,
      surface: 'source',
      card: cardAt(cardTop),
    });

    expect(scroller.scrollTop).toBe(
      RESTING_SCROLL_TOP + (CARET_BOTTOM - (cardTop - CARET_REVEAL_GAP_PX)),
    );
  });

  test.each([
    ['exactly the reveal gap', 0],
    ['far more than the reveal gap', 400],
  ])('leaves the caret alone when it already clears the card by %s', (_, more) => {
    const { scroller } = mountCmHost('textDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, CARET_BOTTOM), 'textDocEditor');
    scroller.scrollTop = RESTING_SCROLL_TOP;
    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);

    revealCaretAboveComposerCard({
      documentPath: DOC_NAME,
      surface: 'source',
      card: cardAt(CARET_BOTTOM + CARET_REVEAL_GAP_PX + more),
    });

    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);
  });

  test('scrolls by one pixel when the caret sits one pixel inside the reveal gap', () => {
    const { scroller } = mountCmHost('textDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, CARET_BOTTOM), 'textDocEditor');
    scroller.scrollTop = RESTING_SCROLL_TOP;
    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);

    revealCaretAboveComposerCard({
      documentPath: DOC_NAME,
      surface: 'source',
      card: cardAt(CARET_BOTTOM + CARET_REVEAL_GAP_PX - 1),
    });

    expect(
      scroller.scrollTop,
      'CARET_REVEAL_GAP_PX is the clearance the caret line must keep above the card, not a ' +
        'threshold the overlap has to exceed before anything happens',
    ).toBe(RESTING_SCROLL_TOP + 1);
  });

  test('leaves a scrollport with no layout box untouched', () => {
    const { scroller } = mountCmHost('textDocEditor', 0);
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, CARET_BOTTOM), 'textDocEditor');
    scroller.scrollTop = RESTING_SCROLL_TOP;
    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);

    revealCaretAboveComposerCard({
      documentPath: DOC_NAME,
      surface: 'source',
      card: cardAt(CARET_BOTTOM + 400),
    });

    expect(
      scroller.scrollTop,
      'a scrollport laid out with no height reports a bottom edge at the TOP of the viewport, and ' +
        '`Math.min` picks it as the occlusion line. That inverts the clamp: a caret painting well ' +
        'clear of the card yields the maximum possible overlap instead of none. Reaching that ' +
        'state through `display: none` would be harmless, because CSSOM View makes the `scrollTop` ' +
        'setter a no-op for an element with no associated box. A collapsed but boxed scrollport ' +
        'has no such protection',
    ).toBe(RESTING_SCROLL_TOP);
  });

  test('leaves the scrollport untouched when the card has no layout box', () => {
    const { scroller } = mountCmHost('textDocEditor');
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, CARET_BOTTOM), 'textDocEditor');
    scroller.scrollTop = RESTING_SCROLL_TOP;
    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);
    const boxless = document.createElement('div');
    boxless.hidden = true;
    fixture.append(boxless);

    revealCaretAboveComposerCard({ documentPath: DOC_NAME, surface: 'source', card: boxless });

    expect(
      scroller.scrollTop,
      'a card with no layout box reports a top of 0, which `Math.min` then takes as the occlusion ' +
        'line for ANY scrollport. The overlap is positive for every caret below -CARET_REVEAL_GAP_PX ' +
        'and no later exit can catch it, so this is the same inversion as the scrollport case and ' +
        'is answered by the same rule',
    ).toBe(RESTING_SCROLL_TOP);
  });
});

describe('resizing a page follows only a caret that was in sight before reflow', () => {
  test.each([
    ['a line hidden by the lower page comes back', 450, 450, 150],
    ['a line below the page stays there', 700, 700, 0],
    ['a line above the page stays there', -20, -20, 0],
    ['a visible line that wraps below the page comes back', 450, 700, 400],
    ['a visible line that wraps above the page comes back', 450, -20, -38],
    ['a line below the page can wrap closer and stay out of view', 700, 450, 0],
    ['a line above the page can wrap below it without pulling the reader along', -20, 450, 0],
  ])('%s', (_, before, after, scrolled) => {
    const { scroller } = mountCmHost('textDocEditor', 500);
    const showCaret = (bottom: number) =>
      registerFullPageCmView(DOC_NAME, cmViewStub(scroller, bottom), 'textDocEditor');
    showCaret(before);
    const text = scroller.firstElementChild as HTMLElement;
    text.contentEditable = 'true';
    text.focus({ preventScroll: true });
    scroller.scrollTop = RESTING_SCROLL_TOP;

    const wasVisible = caretIsInScrollport(DOC_NAME, 'source');
    scroller.style.height = '300px';
    showCaret(after);
    keepCaretInView({
      documentPath: DOC_NAME,
      surface: 'source',
      wasVisible,
    });

    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP + scrolled);
  });

  test.each([
    ['a line above Ask AI stays above it', 300, 220],
    ['a line behind Ask AI was not in sight and stays there', 450, 0],
  ])('%s', (_, bottom, scrolled) => {
    const { scroller } = mountCmHost('textDocEditor', 500);
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, bottom), 'textDocEditor');
    const text = scroller.firstElementChild as HTMLElement;
    text.contentEditable = 'true';
    text.focus({ preventScroll: true });
    scroller.scrollTop = RESTING_SCROLL_TOP;
    publishAskComposerHeight(120);

    const wasVisible = caretIsInScrollport(DOC_NAME, 'source');
    scroller.style.height = '200px';
    keepCaretInView({ documentPath: DOC_NAME, surface: 'source', wasVisible });

    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP + scrolled);
  });

  test('the line fits while a folding composer still reserves its old height', () => {
    const { scroller } = mountCmHost('textDocEditor', 68);
    publishAskComposerHeight(110);
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, 220), 'textDocEditor');
    const text = scroller.firstElementChild as HTMLElement;
    text.contentEditable = 'true';
    text.focus({ preventScroll: true });
    scroller.scrollTop = RESTING_SCROLL_TOP;

    keepCaretInView({
      documentPath: DOC_NAME,
      surface: 'source',
      wasVisible: true,
    });

    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP + 152);
  });

  test('a page that has the keyboard only for reading is left where it is', () => {
    const { scroller } = mountCmHost('textDocEditor', 300);
    registerFullPageCmView(DOC_NAME, cmViewStub(scroller, 450), 'textDocEditor');
    scroller.tabIndex = -1;
    scroller.focus({ preventScroll: true });
    scroller.scrollTop = RESTING_SCROLL_TOP;

    keepCaretInView({
      documentPath: DOC_NAME,
      surface: 'source',
      wasVisible: true,
    });

    expect(scroller.scrollTop).toBe(RESTING_SCROLL_TOP);
  });
});

test('a cursor at the end of an unwrapped line is in sight only while the line is scrolled to it', () => {
  const { scroller } = mountCmHost('sourceEditor');
  const doc = 'long '.repeat(200);
  const view = new EditorView({
    doc,
    selection: { anchor: doc.length },
    parent: scroller.firstElementChild as HTMLElement,
  });
  onTestFinished(() => view.destroy());
  registerFullPageCmView(DOC_NAME, view, 'sourceEditor');

  view.scrollDOM.scrollLeft = view.scrollDOM.scrollWidth;
  expect(view.scrollDOM.scrollLeft).toBeGreaterThan(0);
  expect(caretPlaceIsInSight(DOC_NAME, 'source')).toBe(true);
  view.scrollDOM.scrollLeft = 0;
  expect(caretPlaceIsInSight(DOC_NAME, 'source')).toBe(false);
});
