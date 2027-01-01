import type { EditorView as SourceView } from '@codemirror/view';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import type { Node as PageNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { type RefObject, useLayoutEffect } from 'react';
import {
  compareRelativePositions,
  type Doc,
  decodeStateVector,
  encodeStateVector,
  getState,
  type Transaction,
} from 'yjs';
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { caretPlaceIsInSight } from '@/editor/caret-reveal';
import {
  DOCUMENT_SCROLL_HOST_SELECTOR,
  FULL_PAGE_CM_SCROLLPORTS,
  type FullPageCmHost,
  focusPageForReading,
} from '@/editor/document-scrollports';
import { getEditorPath } from '@/editor/extensions/doc-context';
import {
  getFullPageCmEntryForDoc,
  subscribeFullPageCmViewRegistry,
} from '@/editor/full-page-cm-views';
import type { ProviderPool } from '@/editor/provider-pool';
import {
  type HeldInput,
  heldKeyInput,
  replayIntoProseMirror,
} from '@/editor/rename-focus-held-input';
import { isLanding } from '@/editor/scroll-restore-coordination';
import {
  peekPendingSourceNavigation,
  peekPendingWysiwygNavigation,
} from '@/editor/source-editor-navigation';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { positionsAt, type SelectionPlace, selectionPlace } from '@/editor/ysync-positions';
import { currentRoute, subscribeAddress } from '@/lib/app-route';
import { getBrainScope, registerBrainScopeReset } from '@/lib/brain-scope';
import { coarsePointer } from '@/lib/coarse-pointer';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { lastInputWasKeyboard, lastInputWasTouch } from '@/lib/input-modality';
import { isEditableShortcutTarget } from '@/lib/keyboard-shortcuts';

const DESTINATION_FOCUS_DEADLINE_MS = 10_000;
export const UNREAD_LETTERS_DEADLINE_MS = 2_000;

export const EDITOR_SURFACES =
  '.ProseMirror[contenteditable="true"], .cm-content[contenteditable="true"]';

function isDrawn(element: HTMLElement): boolean {
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
}

export function canTakeFocus(element: HTMLElement): boolean {
  return element.closest('[inert]') === null && isDrawn(element);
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

const SCROLL_KEYS = ['ArrowDown', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp'];
const READING_KEYS = [' ', ...SCROLL_KEYS];
const KEYS_THAT_MOVE_ON = ['Tab', 'Escape', 'ArrowLeft', 'ArrowRight', ...SCROLL_KEYS];

const LETTERS_KEPT = 5;

function lettersAround(before: string, after: string): string {
  return JSON.stringify([before.slice(-LETTERS_KEPT), after.slice(0, LETTERS_KEPT)]);
}

function drawCaretAtOnce(view: SourceView): void {
  const { node, offset } = view.domAtPos(view.state.selection.main.head);
  getSelection()?.collapse(node, offset);
}

const viewUsedLast = new Map<string, PageEditorKind>();
const leftWithCaretInSight = new Set<string>();
const textsUsed = new WeakSet<EventTarget>();

registerBrainScopeReset(() => {
  viewUsedLast.clear();
  leftWithCaretInSight.clear();
});

export function forgetViewUsedLast(documentPath: string): void {
  viewUsedLast.delete(documentPath);
  leftWithCaretInSight.delete(documentPath);
}

export function wasLeftWithCaretInSight(documentPath: string): boolean {
  return leftWithCaretInSight.has(documentPath);
}

export function leavePage(documentPath: string | null): void {
  if (!documentPath || !leftWithCaretInSight.has(documentPath)) return;
  const mode = viewUsedLast.get(documentPath) === 'visual' ? 'wysiwyg' : 'source';
  if (!shownView(documentPath, mode)) return;
  if (!caretPlaceIsInSight(documentPath, mode)) leftWithCaretInSight.delete(documentPath);
}

async function typePendingLetters(view: WritingView, letters: readonly HeldInput[]): Promise<void> {
  for (const letter of letters) {
    if (document.activeElement !== view.text) return;
    view.replay(letter);
    await Promise.resolve();
  }
}

export function goToOpenedPage(
  documentPath: string,
  paneId: string,
  { toWrite = true }: { readonly toWrite?: boolean } = {},
): () => void {
  const region = document.querySelector<HTMLElement>('[data-editor-region]');
  region?.focus({ preventScroll: true });
  let frame = 0;
  let resume = toWrite && leftWithCaretInSight.has(documentPath);
  let letters: HeldInput[] | undefined = [];
  const readInstead = () => {
    resume = false;
  };
  const stop = (event?: Event) => {
    if (event instanceof KeyboardEvent && event.key !== 'Tab') {
      const { key, altKey, target, defaultPrevented } = event;
      if (KEYS_THAT_MOVE_ON.includes(key) || isNativeImeCompositionKey(event)) return readInstead();
      if (!resume || !letters || key === 'Shift' || key === 'CapsLock') return;
      const input = heldKeyInput(event, false);
      if (target !== region || defaultPrevented || altKey || input?.kind !== 'text')
        letters = undefined;
      else {
        if (key !== ' ') event.preventDefault();
        letters.push(input);
      }
      return;
    }
    cancelAnimationFrame(frame);
    window.removeEventListener('compositionstart', readInstead, true);
    window.removeEventListener('wheel', readInstead, true);
    window.removeEventListener('blur', stop);
    stopWaiting();
    unsubscribe();
  };
  const route = currentRoute();
  const unsubscribe = subscribeAddress(() => {
    if (currentRoute() !== route) stop();
  });
  window.addEventListener('compositionstart', readInstead, true);
  window.addEventListener('wheel', readInstead, true);
  window.addEventListener('blur', stop);
  const stopWaiting = onDestinationFocusAbandoned(stop);
  const focusOnceShown = () => {
    if (document.activeElement !== region) return stop();
    const view = shownView(documentPath, 'source') ?? shownView(documentPath, 'wysiwyg');
    const mount = view?.text.closest<HTMLElement>('[data-editor-activity-mount]');
    if (!view || mount?.dataset.editorActivityMount !== paneId) {
      frame = requestAnimationFrame(focusOnceShown);
      return;
    }
    stop();
    const isAsLeft = leftWithCaretInSight.has(documentPath) && placesLeft.get(view.text)?.();
    if (resume && isAsLeft && canTypeOnIn(documentPath, view)) {
      view.typeOn();
      if (letters?.length) void typePendingLetters(view, letters);
    } else focusPageForReading(view.text.closest<HTMLElement>(READING_PLACES));
  };
  frame = requestAnimationFrame(focusOnceShown);
  return stop;
}

interface WritingView {
  readonly mode: EditorModeValue;
  readonly text: HTMLElement;
  readonly holdPlace: (scope: 'paragraph' | 'page') => () => boolean;
  readonly canTypeOn: () => boolean;
  readonly typeOn: () => void;
  readonly replay: (letter: HeldInput) => void;
}

function hasSameText(page: PageNode, before: PageNode): boolean {
  return page.content.size === before.content.size && page.textContent === before.textContent;
}

function writingView(documentPath: string, mode: EditorModeValue): WritingView | undefined {
  if (mode === 'source') {
    const source = getFullPageCmEntryForDoc(documentPath);
    if (!source) return undefined;
    const { view, host, commands } = source;
    return {
      mode,
      text: view.contentDOM,
      replay: (letter) => commands?.replayHeldInput(view, [letter]),
      holdPlace: (scope) => {
        if (!commands?.hasEditHistory(view)) return () => false;
        const { doc, selection } = view.state;
        if (scope === 'page')
          return () => view.state.doc.eq(doc) && view.state.selection.eq(selection);
        const caret = () => {
          const { head } = view.state.selection.main;
          const { from, text } = view.state.doc.lineAt(head);
          const letters = lettersAround(text.slice(0, head - from), text.slice(head - from));
          return { letters, line: text };
        };
        const before = caret();
        return () => {
          const { letters, line } = caret();
          const isAnotherLine = line !== before.line && doc.toJSON().includes(line);
          return letters === before.letters && !isAnotherLine;
        };
      },
      canTypeOn: () => {
        const { readOnly, selection } = view.state;
        return (
          host === 'sourceEditor' &&
          !readOnly &&
          !view.composing &&
          selection.ranges.length === 1 &&
          selection.main.empty
        );
      },
      typeOn: () => {
        view.focus();
        drawCaretAtOnce(view);
        view.dispatch({ scrollIntoView: true });
      },
    };
  }
  const editor = getEditorForDoc(documentPath);
  const view = editor ? getEditorView(editor) : undefined;
  if (!editor || !view) return undefined;
  return {
    mode,
    text: view.dom,
    replay: (letter) => replayIntoProseMirror(view, [letter]),
    holdPlace: (scope) => {
      if (!editor.can().undo() && !editor.can().redo()) return () => false;
      const { doc, selection } = view.state;
      if (scope === 'page')
        return () => hasSameText(view.state.doc, doc) && view.state.selection.eq(selection);
      const caret = () => {
        const { parent, parentOffset } = view.state.selection.$head;
        const text = (from: number, to: number) => parent.textBetween(from, to, '', '\ufffc');
        const letters = lettersAround(
          text(0, parentOffset),
          text(parentOffset, parent.content.size),
        );
        return { letters, place: selectionPlace(view.state)?.head ?? null };
      };
      const before = caret();
      return () => {
        const { letters, place } = caret();
        return letters === before.letters && compareRelativePositions(place, before.place);
      };
    },
    canTypeOn: () =>
      view.editable &&
      !view.composing &&
      view.state.selection instanceof TextSelection &&
      view.state.selection.empty,
    typeOn: () => view.focus(),
  };
}

function shownView(documentPath: string, mode: EditorModeValue): WritingView | undefined {
  const view = writingView(documentPath, mode);
  return view && canTakeFocus(view.text) ? view : undefined;
}

export function giveKeyboardToPage(pane: HTMLElement): void {
  const { editor } = pane.querySelector<TiptapEditorHTMLElement>('.ProseMirror') ?? {};
  const documentPath = editor && textsUsed.has(editor.view.dom) ? getEditorPath(editor) : null;
  const canBeSeen = documentPath !== null && caretPlaceIsInSight(documentPath, 'wysiwyg');
  const view = canBeSeen ? shownView(documentPath, 'wysiwyg') : undefined;
  if (view?.canTypeOn()) view.typeOn();
  else focusPageForReading(pane);
}

function canTypeOnIn(documentPath: string, view: WritingView): boolean {
  const kind = view.mode === 'source' ? 'sourceEditor' : 'visual';
  return viewUsedLast.get(documentPath) === kind && view.canTypeOn();
}

const ownEdits = new WeakMap<Doc, { count: number }>();

const placesLeft = new WeakMap<HTMLElement, () => boolean>();
const isPageAsLeft = new WeakMap<HTMLElement, () => boolean>();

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
  if (field !== text || !view.canTypeOn()) {
    isPageAsLeft.delete(text);
    return;
  }
  const isInPlace = view.holdPlace('page');
  const edits = countOwnEdits(shared);
  const { count } = edits;
  isPageAsLeft.set(text, () => edits.count === count && isInPlace());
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
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    stopWaiting();
  };
  const typeOn = () => {
    const shown = shownView(documentPath, mode);
    if (!shown || isUsedElsewhere(document.activeElement)) return;
    const isAsLeft = isPageAsLeft.get(shown.text)?.() && caretPlaceIsInSight(documentPath, mode);
    if (isAsLeft && canTypeOnIn(documentPath, shown)) shown.typeOn();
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
      if (view && target) textsUsed.add(target);
      const cameFromPage = relatedTarget instanceof Node && page.contains(relatedTarget);
      if (view && cameFromPage) viewUsedLast.set(documentPath, view);
      const markdown = getFullPageCmEntryForDoc(documentPath)?.view.dom;
      if (view || (target instanceof Node && markdown?.contains(target))) return;
      if (cameFromPage || target !== page) viewUsedLast.delete(documentPath);
    };
    page.addEventListener('focusin', noteField, options);
    const noteOtherField = (event: FocusEvent) => {
      const [field] = event.composedPath();
      if (
        field instanceof Element &&
        isEditableShortcutTarget(field) &&
        !page.contains(field) &&
        page.closest('[data-editor-pane-focused]') &&
        !field.closest('[data-find-overlay], [data-slot="command-input"]')
      )
        forgetViewUsedLast(documentPath);
    };
    window.addEventListener('focusin', noteOtherField, options);
    window.addEventListener('focusout', noteOtherField, options);
    const noteReading = (event: Event) => {
      const focused = document.activeElement;
      const isOnPage = focused === page || event.type !== 'keydown';
      if (isOnPage && viewOf(focused) === null && isUse(event))
        leftWithCaretInSight.delete(documentPath);
    };
    for (const sign of ['wheel', 'pointerdown', 'keydown'])
      page.addEventListener(sign, noteReading, { ...options, passive: true });
    const rememberPlace = (field: EventTarget | null) => {
      const kind = viewUsedLast.get(documentPath);
      if (!kind || !(field instanceof Element) || !page.contains(field)) return;
      const inFind = kind === 'sourceEditor' && field.closest('.cm-search') !== null;
      if (!inFind && viewOf(field) !== kind) return;
      const mode = kind === 'visual' ? 'wysiwyg' : 'source';
      const view = writingView(documentPath, mode);
      if (!view) return;
      leftWithCaretInSight.delete(documentPath);
      if (!inFind) placesLeft.set(view.text, view.holdPlace('paragraph'));
      const canGoOn = placesLeft.get(view.text)?.() && view.canTypeOn() && isDrawn(view.text);
      if (canGoOn && caretPlaceIsInSight(documentPath, mode))
        leftWithCaretInSight.add(documentPath);
    };
    page.addEventListener('focusout', (event) => rememberPlace(event.target), options);
    return () => {
      rememberPlace(document.activeElement);
      untilGone.abort();
    };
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
