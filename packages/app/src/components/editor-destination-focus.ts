import type { EditorView as SourceView } from '@codemirror/view';
import type { Editor } from '@tiptap/core';
import type { Node as PageNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView as PageView } from '@tiptap/pm/view';
import { type RefObject, useLayoutEffect } from 'react';
import { type Doc, decodeStateVector, encodeStateVector, getState, type Transaction } from 'yjs';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { caretPlaceIsInSight } from '@/editor/caret-reveal';
import {
  DOCUMENT_SCROLL_HOST_SELECTOR,
  FULL_PAGE_CM_SCROLLPORTS,
  type FullPageCmHost,
  focusPageForReading,
} from '@/editor/document-scrollports';
import {
  type FullPageCmEntry,
  getFullPageCmEntryForDoc,
  subscribeFullPageCmViewRegistry,
} from '@/editor/full-page-cm-views';
import type { ProviderPool } from '@/editor/provider-pool';
import { isLanding } from '@/editor/scroll-restore-coordination';
import {
  peekPendingSourceNavigation,
  peekPendingWysiwygNavigation,
} from '@/editor/source-editor-navigation';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { positionsAt, type SelectionPlace, selectionPlace } from '@/editor/ysync-positions';
import { getBrainScope, registerBrainScopeReset } from '@/lib/brain-scope';
import { coarsePointer } from '@/lib/coarse-pointer';
import { lastInputWasKeyboard, lastInputWasTouch } from '@/lib/input-modality';

const DESTINATION_FOCUS_DEADLINE_MS = 10_000;
export const UNREAD_LETTERS_DEADLINE_MS = 2_000;

export const EDITOR_SURFACES =
  '.ProseMirror[contenteditable="true"], .cm-content[contenteditable="true"]';

export function canTakeFocus(element: HTMLElement): boolean {
  return (
    element.closest('[inert]') === null &&
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden'
  );
}

export function focusDestinationEditor(
  scope: ParentNode,
  isDestination: (editor: HTMLElement) => boolean = () => true,
): boolean {
  for (const editor of scope.querySelectorAll<HTMLElement>(EDITOR_SURFACES)) {
    if (!isDestination(editor) || !canTakeFocus(editor)) continue;
    editor.focus({ preventScroll: true });
    if (document.activeElement === editor) return true;
  }
  return false;
}

export function onDestinationFocusAbandoned(abandon: (event?: Event) => void): () => void {
  const deadline = window.setTimeout(abandon, DESTINATION_FOCUS_DEADLINE_MS);
  window.addEventListener('pointerdown', abandon, true);
  window.addEventListener('keydown', abandon, true);
  return () => {
    window.clearTimeout(deadline);
    window.removeEventListener('pointerdown', abandon, true);
    window.removeEventListener('keydown', abandon, true);
  };
}

interface Caret {
  readonly anchor: number;
  readonly head: number;
  readonly place: SelectionPlace | null;
}

interface PageEditor {
  readonly element: HTMLElement;
  readonly caret: () => Caret;
  readonly focusAt: (caret: Caret) => void;
}

type PageEditorKind = 'visual' | FullPageCmHost;

function visualEditor(documentPath: string): PageEditor | undefined {
  const editor = getEditorForDoc(documentPath);
  const view = editor ? getEditorView(editor) : undefined;
  if (!view) return undefined;
  return {
    element: view.dom,
    caret: () => {
      const { anchor, head } = view.state.selection;
      return { place: selectionPlace(view.state) ?? null, anchor, head };
    },
    focusAt: ({ place, ...numbers }) => {
      const { anchor, head } = (place && positionsAt(view.state, place)) ?? numbers;
      const { doc, tr } = view.state;
      const at = (position: number) => doc.resolve(Math.min(position, doc.content.size));
      view.focus();
      view.dispatch(tr.setSelection(TextSelection.between(at(anchor), at(head))).scrollIntoView());
    },
  };
}

function codeMirrorEditor(documentPath: string, host: FullPageCmHost): PageEditor | undefined {
  const entry = getFullPageCmEntryForDoc(documentPath);
  if (entry?.host !== host) return undefined;
  const { view, commands } = entry;
  return {
    element: view.contentDOM,
    caret: () => {
      const { anchor, head } = view.state.selection.main;
      return { place: commands?.selectionPlace(view) ?? null, anchor, head };
    },
    focusAt: ({ place, ...numbers }) => {
      const { anchor, head } = (place && commands?.positionsAt(view, place)) ?? numbers;
      const { length } = view.state.doc;
      view.focus();
      view.dispatch({
        selection: { anchor: Math.min(anchor, length), head: Math.min(head, length) },
        scrollIntoView: true,
      });
    },
  };
}

function pageEditor(documentPath: string, kind: PageEditorKind): PageEditor | undefined {
  return kind === 'visual' ? visualEditor(documentPath) : codeMirrorEditor(documentPath, kind);
}

function focusedPageEditorKind(documentPath: string, focused: Element): PageEditorKind | null {
  if (visualEditor(documentPath)?.element === focused) return 'visual';
  const codeMirror = getFullPageCmEntryForDoc(documentPath);
  return codeMirror?.view.contentDOM === focused && codeMirror.host !== 'mermaidDocEditor'
    ? codeMirror.host
    : null;
}

const READING_PLACES = ['[data-editor-region]', ...Object.values(FULL_PAGE_CM_SCROLLPORTS)].join();

export function pageEditorHasFocus(documentPath: string | null): boolean {
  const focused = document.activeElement;
  if (!focused || coarsePointer() || lastInputWasTouch()) return false;
  if (focused.matches(READING_PLACES)) return true;
  return documentPath !== null && focusedPageEditorKind(documentPath, focused) !== null;
}

const KEYS_THAT_MOVE_ON = [
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
];

function canTypeOnInSource({ view, host, commands }: FullPageCmEntry): boolean {
  const { readOnly, selection } = view.state;
  const keepsItsCaret = host === 'sourceEditor';
  const hasWrittenHere = commands?.canUndo(view) === true;
  const hasOneCaret = selection.ranges.length === 1 && selection.main.empty;
  return keepsItsCaret && hasWrittenHere && !readOnly && hasOneCaret;
}

function canTypeOnInPage(editor: Editor, view: PageView): boolean {
  const hasWrittenHere = editor.can().undo();
  return hasWrittenHere && view.editable && view.state.selection.empty;
}

function drawCaretAtOnce(view: SourceView): void {
  const { node, offset } = view.domAtPos(view.state.selection.main.head);
  getSelection()?.collapse(node, offset);
}

const viewUsedLast = new Map<string, PageEditorKind>();

registerBrainScopeReset(() => viewUsedLast.clear());

export function forgetViewUsedLast(documentPath: string): void {
  viewUsedLast.delete(documentPath);
}

function goToSource(entry: FullPageCmEntry, toWrite: boolean): void {
  const { view, host } = entry;
  if (!toWrite || !canTypeOnInSource(entry)) {
    focusPageForReading(view.contentDOM.closest<HTMLElement>(FULL_PAGE_CM_SCROLLPORTS[host]));
    return;
  }
  view.focus();
  view.dispatch({ scrollIntoView: true });
  drawCaretAtOnce(view);
}

export function goToOpenedPage(
  documentPath: string,
  paneId: string,
  { toWrite = true }: { readonly toWrite?: boolean } = {},
): () => void {
  const region = document.querySelector<HTMLElement>('[data-editor-region]');
  region?.focus({ preventScroll: true });
  let frame = 0;
  const stop = (event?: Event) => {
    if (event instanceof KeyboardEvent && !KEYS_THAT_MOVE_ON.includes(event.key)) return;
    cancelAnimationFrame(frame);
    stopWaiting();
  };
  const stopWaiting = onDestinationFocusAbandoned(stop);
  const focusOnceShown = () => {
    if (document.activeElement !== region) return stop();
    const source = getFullPageCmEntryForDoc(documentPath);
    const used = viewUsedLast.get(documentPath);
    if (source && canTakeFocus(source.view.contentDOM)) {
      stop();
      return goToSource(source, toWrite && used === source.host);
    }
    const editor = getEditorForDoc(documentPath);
    const view = editor ? getEditorView(editor) : undefined;
    const mount = view?.dom.closest<HTMLElement>('[data-editor-activity-mount]');
    if (
      !editor ||
      !view ||
      mount?.dataset.editorActivityMount !== paneId ||
      !canTakeFocus(view.dom)
    ) {
      frame = requestAnimationFrame(focusOnceShown);
      return;
    }
    stop();
    if (toWrite && used === 'visual' && canTypeOnInPage(editor, view)) view.focus();
    else focusPageForReading(view.dom.closest<HTMLElement>(DOCUMENT_SCROLL_HOST_SELECTOR));
  };
  frame = requestAnimationFrame(focusOnceShown);
  return stop;
}

interface ShownView {
  readonly text: HTMLElement;
  readonly holdPlace: () => () => boolean;
  readonly canTypeOn: () => boolean;
  readonly typeOn: () => void;
}

function hasSameText(page: PageNode, before: PageNode): boolean {
  return page.content.size === before.content.size && page.textContent === before.textContent;
}

function shownView(documentPath: string, mode: EditorModeValue): ShownView | undefined {
  if (mode === 'source') {
    const source = getFullPageCmEntryForDoc(documentPath);
    if (source?.host !== 'sourceEditor' || !canTakeFocus(source.view.contentDOM)) return undefined;
    const { view } = source;
    return {
      text: view.contentDOM,
      holdPlace: () => {
        const { doc, selection } = view.state;
        return () => view.state.doc.eq(doc) && view.state.selection.eq(selection);
      },
      canTypeOn: () => canTypeOnInSource(source),
      typeOn: () => {
        view.focus();
        drawCaretAtOnce(view);
      },
    };
  }
  const editor = getEditorForDoc(documentPath);
  const view = editor ? getEditorView(editor) : undefined;
  if (!editor || !view || !canTakeFocus(view.dom)) return undefined;
  return {
    text: view.dom,
    holdPlace: () => {
      const { doc, selection } = view.state;
      return () => hasSameText(view.state.doc, doc) && view.state.selection.eq(selection);
    },
    canTypeOn: () => canTypeOnInPage(editor, view),
    typeOn: () => view.focus(),
  };
}

const ownEdits = new WeakMap<Doc, { count: number }>();

const placesLeft = new WeakMap<HTMLElement, () => boolean>();

function countOwnEdits(shared: Doc): { readonly count: number } {
  const counted = ownEdits.get(shared);
  if (counted) return counted;
  const edits = { count: 0 };
  ownEdits.set(shared, edits);
  shared.on('afterTransaction', ({ local, changed }: Transaction) => {
    if (local && changed.size > 0) edits.count += 1;
  });
  return edits;
}

export function leaveView(documentPath: string, mode: EditorModeValue, shared: Doc): void {
  const field = document.activeElement;
  const isInPage = field?.parentElement?.closest(DOCUMENT_SCROLL_HOST_SELECTOR);
  if (isInPage && field instanceof HTMLElement) field.blur();
  const view = shownView(documentPath, mode);
  if (!view) return;
  const { text } = view;
  if (field !== text) {
    placesLeft.delete(text);
    return;
  }
  const isInPlace = view.holdPlace();
  const edits = countOwnEdits(shared);
  const { count } = edits;
  placesLeft.set(text, () => edits.count === count && isInPlace());
}

function isUsedElsewhere(focused: Element | null): boolean {
  return (
    focused instanceof HTMLElement &&
    focused !== document.body &&
    !focused.matches(READING_PLACES) &&
    canTakeFocus(focused)
  );
}

export function goOnInOtherView(
  documentPath: string,
  mode: EditorModeValue,
  shared: Doc,
): () => void {
  if (coarsePointer() || !lastInputWasKeyboard() || !ownEdits.has(shared)) return () => {};
  const placeToShow =
    mode === 'source' ? peekPendingSourceNavigation : peekPendingWysiwygNavigation;
  const kind = mode === 'source' ? 'sourceEditor' : 'visual';
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    stopWaiting();
  };
  const typeOn = () => {
    const shown = shownView(documentPath, mode);
    if (!shown?.canTypeOn() || isUsedElsewhere(document.activeElement)) return;
    if (viewUsedLast.get(documentPath) !== kind || !placesLeft.get(shown.text)?.()) return;
    if (caretPlaceIsInSight(documentPath, mode)) shown.typeOn();
  };
  const stopWaiting = onDestinationFocusAbandoned((event) => {
    if (!(event instanceof KeyboardEvent) || KEYS_THAT_MOVE_ON.includes(event.key)) return stop();
    if (!event.altKey && !event.ctrlKey && !event.metaKey) typeOn();
  });
  const follow = () => {
    const isMoving = isLanding(documentPath) || placeToShow(documentPath) !== null;
    if (isMoving || shownView(documentPath, mode) === undefined) {
      frame = requestAnimationFrame(follow);
      return;
    }
    typeOn();
    stop();
  };
  frame = requestAnimationFrame(follow);
  return stop;
}

interface InterruptedTyping {
  readonly brainPath: string | null;
  readonly documentPath: string;
  readonly kind: PageEditorKind;
  readonly caret: Caret;
  readonly written: Uint8Array;
  readonly watch: AbortController;
}

// precedent #project-scope-as-one-unit app-wide: where the person typed when the brain's server ended, taken back by the window that opens the same brain on its next server.
let interrupted: InterruptedTyping | null = null;

function forgetInterruptedTyping(): void {
  interrupted?.watch.abort();
  interrupted = null;
}

function rememberInterruptedTyping(documentPath: string, scope: HTMLElement, page: Doc): void {
  const focused = document.activeElement;
  if (!document.hasFocus() || !focused?.matches(EDITOR_SURFACES) || !scope.contains(focused))
    return;
  const kind = focusedPageEditorKind(documentPath, focused);
  const editor = kind === null ? undefined : pageEditor(documentPath, kind);
  if (kind === null || editor === undefined) return;
  forgetInterruptedTyping();
  const watch = new AbortController();
  const { signal } = watch;
  for (const sign of ['focusin', 'pointerdown', 'wheel'])
    document.addEventListener(sign, forgetInterruptedTyping, { capture: true, signal });
  window.addEventListener('blur', forgetInterruptedTyping, { signal });
  interrupted = {
    brainPath: getBrainScope().brainPath,
    documentPath,
    kind,
    caret: editor.caret(),
    written: encodeStateVector(page),
    watch,
  };
}

function holdsAllOf(written: Uint8Array, page: Doc): boolean {
  for (const [client, clock] of decodeStateVector(written))
    if (getState(page.store, client) < clock) return false;
  return true;
}

function interruptedTypingIn(documentPath: string): InterruptedTyping | null {
  return interrupted?.documentPath === documentPath &&
    interrupted.brainPath === getBrainScope().brainPath
    ? interrupted
    : null;
}

function endAutomaticScrolling(page: HTMLElement): void {
  page.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
}

const READING_KEYS = [' ', 'ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp'];

function isUse(event: Event): boolean {
  if (!(event instanceof KeyboardEvent)) return true;
  const { key, altKey, ctrlKey, metaKey } = event;
  if (key === 'Escape' || key === 'Shift') return false;
  if (!altKey && !ctrlKey && !metaKey) return true;
  return key !== 'Tab' && KEYS_THAT_MOVE_ON.includes(key);
}

export function useViewUsedLast(pane: RefObject<HTMLElement | null>, documentPath: string): void {
  useLayoutEffect(() => {
    const page = pane.current;
    if (!page) return;
    const untilGone = new AbortController();
    const options = { capture: true, signal: untilGone.signal };
    const viewOf = (field: EventTarget | null) =>
      field instanceof Element ? focusedPageEditorKind(documentPath, field) : null;
    const noteUse = (event: Event) => {
      const view = viewOf(document.activeElement);
      if (view && isUse(event)) viewUsedLast.set(documentPath, view);
    };
    for (const use of ['click', 'contextmenu', 'keydown', 'beforeinput', 'paste'])
      page.addEventListener(use, noteUse, options);
    const noteField = ({ target, relatedTarget }: FocusEvent) => {
      const view = viewOf(target);
      const cameFromPage = relatedTarget instanceof Node && page.contains(relatedTarget);
      if (view && cameFromPage) viewUsedLast.set(documentPath, view);
      if (!view && (cameFromPage || target !== page)) viewUsedLast.delete(documentPath);
    };
    page.addEventListener('focusin', noteField, options);
    return () => untilGone.abort();
  }, [pane, documentPath]);
}

export function usePageReadingKeys(
  pane: RefObject<HTMLElement | null>,
  documentPath: string | null,
): void {
  useLayoutEffect(() => {
    if (documentPath === null) return;
    const untilPressedElsewhere = new AbortController();
    const { signal } = untilPressedElsewhere;
    const readOn = (event: KeyboardEvent) => {
      if (
        event.target !== document.body ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !READING_KEYS.includes(event.key) ||
        interruptedTypingIn(documentPath) !== null
      )
        return;
      const page = pane.current;
      if (!page || !canTakeFocus(page)) return;
      endAutomaticScrolling(page);
      focusPageForReading(page);
    };
    document.addEventListener('keydown', readOn, { signal });
    document.addEventListener('pointerdown', () => untilPressedElsewhere.abort(), {
      capture: true,
      signal,
    });
    return () => untilPressedElsewhere.abort();
  }, [pane, documentPath]);
}

export function useEditorFocusAfterServerRestart(
  pool: ProviderPool | null,
  documentPath: string | undefined,
  scope: HTMLElement | undefined,
): void {
  useLayoutEffect(() => {
    if (!pool || !documentPath || !scope) return;

    let stopWaiting = () => {};
    const waitForEditor = (endedEntry: ReturnType<ProviderPool['peek']>) => {
      let lettersOverdue = false;
      let lettersTimer: ReturnType<typeof setTimeout> | undefined;
      const resume = () => {
        const typing = interruptedTypingIn(documentPath);
        if (typing === null) {
          stopWaiting();
          return;
        }
        const recovery = pool.getServerRestartRecoveryState();
        if (recovery.kind !== 'idle' && recovery.failedPaths.includes(documentPath)) {
          forgetInterruptedTyping();
          return;
        }
        if (recovery.kind === 'recovering' && recovery.documentPaths.includes(documentPath)) return;
        const entry = pool.peek(documentPath);
        if (entry?.kind !== 'active' || entry === endedEntry) return;
        const active = document.activeElement;
        if (!document.hasFocus() || (active !== null && active !== document.body)) {
          forgetInterruptedTyping();
          return;
        }
        const editor = pageEditor(documentPath, typing.kind);
        if (
          !editor?.element.matches(EDITOR_SURFACES) ||
          !scope.contains(editor.element) ||
          !canTakeFocus(editor.element)
        )
          return;
        const lettersBack =
          holdsAllOf(typing.written, entry.provider.document) ||
          (entry.hasSynced && entry.persistence?.synced !== false && !pool.hasPendingReplay());
        if (!lettersBack && !lettersOverdue) {
          if (lettersTimer === undefined)
            lettersTimer = setTimeout(() => {
              lettersOverdue = true;
              resume();
            }, UNREAD_LETTERS_DEADLINE_MS);
          return;
        }
        editor.focusAt(typing.caret);
      };
      const observer = new MutationObserver(resume);
      observer.observe(scope, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['inert', 'style', 'class', 'contenteditable'],
      });
      const unsubscribes = [
        subscribeEditorRegistry(resume),
        subscribeFullPageCmViewRegistry(resume),
        pool.addUnsyncedWorkListener(resume),
      ];
      stopWaiting = () => {
        clearTimeout(lettersTimer);
        observer.disconnect();
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
      resume();
    };
    const unsubscribe = pool.onServerRestartRecoveryStart((documentPaths) => {
      stopWaiting();
      const ended = pool.peek(documentPath);
      if (ended?.kind === 'active' && documentPaths.includes(documentPath))
        rememberInterruptedTyping(documentPath, scope, ended.provider.document);
      if (interruptedTypingIn(documentPath) !== null) waitForEditor(ended);
    });
    if (interruptedTypingIn(documentPath) !== null) waitForEditor(null);
    return () => {
      unsubscribe();
      stopWaiting();
    };
  }, [pool, documentPath, scope]);
}
