import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { documentEditorKind, listedDocumentEditorKind } from '@/components/document-editor-kind';
import { isEditableKeyboardTarget } from '@/components/file-tree-path-helpers';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { docPathFromHash, hashNamesDocument } from '@/lib/doc-hash';
import { deepActiveElement } from '@/lib/focus-return';
import { matchesPrimaryModifier, shortcutKey } from '@/lib/keyboard-shortcuts';
import { getEditorForDoc } from './active-editor';
import { caretPlaceIsInSight } from './caret-reveal';
import { isReplayedPaste } from './clipboard/plain-paste-request';
import { installShiftTracker } from './clipboard/shift-tracker';
import {
  DOCUMENT_SCROLL_HOST_SELECTOR,
  FULL_PAGE_CM_SCROLLPORTS,
  focusPageForReading,
} from './document-scrollports';
import {
  clearRenameSnapshot,
  peekRenameSnapshot,
  type RenameSelectionJSON,
  storeRenameSnapshot,
} from './editor-cache';
import { getEditorPageId } from './extensions/doc-context';
import { type FullPageCmEntry, getFullPageCmEntryForDoc } from './full-page-cm-views';
import { tellWhetherPageTakesTyping } from './page-taking-typing';
import {
  type HeldInput,
  heldKeyInput,
  heldPaste,
  replayIntoProseMirror,
  withoutCommands,
} from './rename-focus-held-input';
import { getEditorView } from './utils/get-editor-view';
import { positionsAt, type SelectionPlace, selectionPlace } from './ysync-positions';

export type RenameFocusMode = 'wysiwyg' | 'source' | 'text';

type FocusIdentity = { documentPath: string; mode: RenameFocusMode } | null;
type KeptSelection = {
  readonly takenIn: 'page' | 'text';
  readonly anchor: number;
  readonly head: number;
  readonly place: SelectionPlace | null;
};
type FocusIntent = {
  generation: number;
  pageId: string | null;
  opensBeforeItIsMade?: boolean;
  cameFromPath?: string | null;
  fromDocumentPath: string | null;
  toDocumentPath: string | null;
  mode: RenameFocusMode | null;
  reason: 'dom-owner' | 'explicit-ui';
  actionInFlight: boolean;
  staysInFiles?: boolean;
  reading?: boolean;
  sourceSelection: KeptSelection | null;
  sourceDom: HTMLElement | null;
  unsubscribeRoute: () => void;
};

const readingPanes = new WeakSet<HTMLElement>();

function readingPaneOf(dom: Element): HTMLElement | null {
  return dom.closest<HTMLElement>(
    `${FULL_PAGE_CM_SCROLLPORTS.textDocEditor}, ${DOCUMENT_SCROLL_HOST_SELECTOR}`,
  );
}

export function rememberPageFocus(target: Element): void {
  const pane = readingPaneOf(target);
  if (!pane) return;
  if (target === pane) readingPanes.add(pane);
  else readingPanes.delete(pane);
}

let activeIdentity: FocusIdentity = null;
let pending: FocusIntent | null = null;
let nextGeneration = 0;
let lastClaimedMount: object | null = null;
let claimedTarget: HTMLElement | null = null;
let claimedFocus: (() => void) | null = null;
let heldInput: HeldInput[] = [];
let orphanedInput: (Pick<
  FocusIntent,
  'generation' | 'pageId' | 'mode' | 'opensBeforeItIsMade' | 'sourceSelection'
> & {
  documentPath: string;
  input: HeldInput[];
})[] = [];

registerBrainScopeReset(() => {
  if (pending !== null) cancelRenameFocusIntent();
  orphanedInput = [];
});

const LONGEST_HOLD_MS = 30_000;
const KEYS_TYPED_INTO_A_PAGE = new Set(['Enter', 'Backspace']);
const CHORD_KEYS_FILES_ACTS_ON = new Set(['z', 'y', 'a', 'c', 'x', 'd', 'backspace']);

export function getRenameFocusTarget(): string | null {
  return pending?.toDocumentPath ?? null;
}

export function awaitsListingOf(documentPath: string): boolean {
  return pending?.toDocumentPath === documentPath && !pending.opensBeforeItIsMade;
}

tellWhetherPageTakesTyping(() => getRenameFocusTarget() !== null);

export function hasInputWaitingFor(documentPath: string): boolean {
  return orphanedInput.some((waiting) => waiting.documentPath === documentPath);
}

const CODE_MIRROR_HOST_BY_MODE = { source: 'sourceEditor', text: 'textDocEditor' } as const;

function codeMirrorEntry(
  documentPath: string | null,
  mode: RenameFocusMode | null,
): FullPageCmEntry | null {
  if (documentPath === null || (mode !== 'source' && mode !== 'text')) return null;
  const entry = getFullPageCmEntryForDoc(documentPath);
  return entry?.host === CODE_MIRROR_HOST_BY_MODE[mode] ? entry : null;
}

function editingDom(documentPath: string | null, mode: RenameFocusMode | null): HTMLElement | null {
  if (mode !== 'wysiwyg') return codeMirrorEntry(documentPath, mode)?.view.contentDOM ?? null;
  const editor = documentPath === null ? null : getEditorForDoc(documentPath);
  return editor ? (getEditorView(editor)?.dom ?? null) : null;
}

function shownPageId(documentPath: string | null, mode: RenameFocusMode | null): string | null {
  if (mode === 'source' || mode === 'text') {
    const entry = codeMirrorEntry(documentPath, mode);
    return entry?.commands?.pageId(entry.view) ?? null;
  }
  const editor = documentPath === null ? null : getEditorForDoc(documentPath);
  return editor ? getEditorPageId(editor) : null;
}

function isAnotherPage(pageId: string | null, shown: string | null): boolean {
  return pageId !== null && shown !== null && shown !== pageId;
}

function showsAnotherPage(
  pageId: string | null,
  documentPath: string | null,
  mode: RenameFocusMode | null,
): boolean {
  return isAnotherPage(pageId, shownPageId(documentPath, mode));
}

function containsFocus(documentPath: string, mode: RenameFocusMode): boolean {
  const active = document.activeElement;
  const dom = editingDom(documentPath, mode);
  return !!dom && !!active && dom.contains(active);
}

export function pageHasKeyboard(documentPath: string): boolean {
  if (pending?.toDocumentPath === documentPath) return true;
  return (
    activeIdentity?.documentPath === documentPath &&
    containsFocus(documentPath, activeIdentity.mode)
  );
}

function captureSourceSelection(
  documentPath: string | null,
  mode: RenameFocusMode | null,
): KeptSelection | null {
  const entry = codeMirrorEntry(documentPath, mode);
  if (entry === null) return null;
  const { anchor, head } = entry.view.state.selection.main;
  const place = entry.commands?.selectionPlace(entry.view) ?? null;
  return { takenIn: 'text', anchor, head, place };
}

function captureSelection(
  documentPath: string | null,
  mode: RenameFocusMode | null,
): KeptSelection | null {
  if (mode !== 'wysiwyg') return captureSourceSelection(documentPath, mode);
  const state = documentPath === null ? undefined : getEditorForDoc(documentPath)?.state;
  if (!(state?.selection instanceof TextSelection)) return null;
  const { anchor, head } = state.selection;
  return { takenIn: 'page', anchor, head, place: selectionPlace(state) ?? null };
}

function restoreSelection(
  documentPath: string,
  mode: RenameFocusMode | null,
  selection: KeptSelection | null,
): void {
  if (selection === null || (selection.takenIn === 'page') !== (mode === 'wysiwyg')) return;
  const { place, ...numbers } = selection;
  if (mode === 'wysiwyg') {
    const editor = getEditorForDoc(documentPath);
    const found = editor && place && positionsAt(editor.state, place);
    if (found) editor.commands.setTextSelection({ from: found.anchor, to: found.head });
    return;
  }
  const entry = codeMirrorEntry(documentPath, mode);
  if (entry === null) return;
  const { view, commands } = entry;
  const { anchor, head } = (place && commands?.positionsAt(view, place)) ?? numbers;
  const { length } = view.state.doc;
  view.dispatch({
    selection: {
      anchor: Math.max(0, Math.min(anchor, length)),
      head: Math.max(0, Math.min(head, length)),
    },
  });
}

function replayHeldInput(
  documentPath: string,
  mode: RenameFocusMode | null,
  input: readonly HeldInput[],
  pageId: string | null,
): boolean {
  if (showsAnotherPage(pageId, documentPath, mode)) return false;
  if (mode !== 'wysiwyg') {
    const entry = codeMirrorEntry(documentPath, mode);
    if (!entry?.commands || !entry.view.dom.isConnected) return false;
    const isBlank = entry.view.state.doc.length === 0;
    entry.commands.replayHeldInput(entry.view, isBlank ? input : withoutCommands(input));
    if (pending?.toDocumentPath === documentPath)
      pending.sourceSelection = captureSourceSelection(documentPath, mode);
    return true;
  }
  const editor = getEditorForDoc(documentPath);
  const view = editor && !editor.isDestroyed ? getEditorView(editor) : undefined;
  if (!view?.dom.isConnected) return false;
  replayIntoProseMirror(view, isBlankPage(view.state.doc) ? input : withoutCommands(input));
  return true;
}

function isBlankPage({ childCount, firstChild }: ProseMirrorNode): boolean {
  return childCount === 1 && firstChild?.type.name === 'paragraph' && firstChild.content.size === 0;
}

function releaseHeldInput(documentPath: string, mode: RenameFocusMode): void {
  if (heldInput.length === 0) return;
  const input = heldInput;
  heldInput = [];
  if (!replayHeldInput(documentPath, mode, input, pending?.pageId ?? null))
    heldInput = [...input, ...heldInput];
}

function settleHeldInput(intent: FocusIntent): void {
  if (heldInput.length === 0) return;
  const {
    generation,
    pageId,
    opensBeforeItIsMade,
    fromDocumentPath,
    toDocumentPath,
    mode,
    reason,
    sourceSelection,
  } = intent;
  const moved = reason === 'explicit-ui' && toDocumentPath !== null;
  const input = heldInput;
  heldInput = [];
  if (toDocumentPath && replayHeldInput(toDocumentPath, mode, input, pageId)) return;
  if (fromDocumentPath && !moved && replayHeldInput(fromDocumentPath, mode, input, pageId)) return;
  if (toDocumentPath)
    orphanedInput.push({
      generation,
      pageId,
      mode,
      opensBeforeItIsMade,
      documentPath: toDocumentPath,
      input,
      sourceSelection,
    });
}

function deliverOrphanedInput(
  documentPath: string,
  mode: RenameFocusMode,
  eligible: boolean,
  shown: string | null,
): void {
  const orphan = orphanedInput.find(
    (waiting) =>
      (waiting.pageId === null || shown === null
        ? waiting.documentPath === documentPath
        : waiting.pageId === shown) && (waiting.mode === null ? eligible : waiting.mode === mode),
  );
  if (!orphan) return;
  orphanedInput = orphanedInput.filter((waiting) => waiting !== orphan);
  if (!containsFocus(documentPath, mode))
    restoreSelection(documentPath, mode, orphan.sourceSelection);
  if (!replayHeldInput(documentPath, mode, orphan.input, orphan.pageId)) orphanedInput.push(orphan);
}

function isFileTree(target: EventTarget | null): boolean {
  return target instanceof Element && target.matches('file-tree-container');
}

function isPageItself(target: EventTarget | null): boolean {
  return (
    target === document.body ||
    target === document.documentElement ||
    (target instanceof Element && target.matches(DOCUMENT_SCROLL_HOST_SELECTOR)) ||
    isFocusedOnlyByTheApp(target)
  );
}

function isFocusedOnlyByTheApp(target: EventTarget | null): boolean {
  const control = controlAt(target);
  return pending?.fromDocumentPath === null && control !== null && control.tabIndex < 0;
}

function controlAt(target: EventTarget | null): HTMLElement | null {
  return target instanceof HTMLElement &&
    target !== document.body &&
    !target.matches(DOCUMENT_SCROLL_HOST_SELECTOR) &&
    !isFileTree(target) &&
    !isEditableKeyboardTarget(target)
    ? target
    : null;
}

function takesTyping(documentPath: string | null): boolean {
  if (documentPath === null) return false;
  const kind = documentEditorKind(documentPath);
  return kind === 'markdown' || kind === 'text';
}

function pressesOpenerAgain({ clientX, clientY }: PointerEvent): boolean {
  if (pending?.fromDocumentPath !== null || !(pending.sourceDom instanceof HTMLButtonElement))
    return false;
  const { left, right, top, bottom } = pending.sourceDom.getBoundingClientRect();
  return clientX > left && clientX < right && clientY > top && clientY < bottom;
}

function holdsInputFor(event: Event): boolean {
  return holdsInputAt(event.target, event.composedPath()[0] ?? null);
}

function holdsInputAt(target: EventTarget | null, innermost: EventTarget | null): boolean {
  if (
    !pending ||
    pending.reading ||
    !takesTyping(pending.toDocumentPath ?? pending.fromDocumentPath)
  )
    return false;
  if (isPageItself(target)) return true;
  if (isFileTree(target)) return !pending.staysInFiles && !isEditableKeyboardTarget(innermost);
  if (heldInput.length > 0 && claimedTarget === null && isInEditorOfNewPage(target)) return true;
  return (
    pending.toDocumentPath !== null &&
    target instanceof Node &&
    !!pending.sourceDom?.contains(target)
  );
}

function heldKey(event: KeyboardEvent): HeldInput | null {
  const input = heldKeyInput(event, pending?.mode === 'source' || pending?.mode === 'text');
  if (input?.kind === 'key' && (input.ctrlKey || input.metaKey)) {
    if (pending?.fromDocumentPath !== null) return null;
    const selectsPage =
      chordKey(event) === 'a' &&
      !input.shiftKey &&
      matchesPrimaryModifier(event) &&
      !isFileTree(event.target);
    return heldInput.length > 0 || selectsPage ? input : null;
  }
  const onControl = isFileTree(event.target) || controlAt(event.target) !== null;
  if (onControl && input?.kind === 'key' && !KEYS_TYPED_INTO_A_PAGE.has(input.key)) return null;
  return input;
}

function chordKey(event: KeyboardEvent): string {
  return ((event.ctrlKey || event.metaKey) && !event.altKey && shortcutKey(event)) || '';
}

function commandsFiles(event: KeyboardEvent): boolean {
  if (isEditorTarget(event.target)) return false;
  return event.key === 'Delete' || CHORD_KEYS_FILES_ACTS_ON.has(chordKey(event));
}

function isDestinationTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !pending?.toDocumentPath) return false;
  if (claimedTarget?.contains(target)) return true;
  return !!editingDom(pending.toDocumentPath, pending.mode)?.contains(target);
}

function releaseIntoPageAt(target: EventTarget | null): void {
  if (!pending || pending.mode === null) return;
  const { fromDocumentPath, toDocumentPath, mode } = pending;
  if (toDocumentPath !== null) {
    if (isDestinationTarget(target)) releaseHeldInput(toDocumentPath, mode);
  } else if (fromDocumentPath !== null && isEditorTarget(target)) {
    releaseHeldInput(fromDocumentPath, mode);
  }
}

function onKeyDown(event: Event): void {
  if (!(event instanceof KeyboardEvent)) return;
  if (holdsInputFor(event)) {
    if (chordKey(event) === 'v' && controlAt(event.target)) {
      event.stopImmediatePropagation();
      return;
    }
    const input = heldKey(event);
    if (input || (heldInput.length > 0 && commandsFiles(event))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (input) heldInput.push(input);
      return;
    }
  } else {
    releaseIntoPageAt(event.target);
  }
  onNavigationKeyDown(event);
}

function onPaste(event: ClipboardEvent): void {
  if (isReplayedPaste(event)) return;
  if (!holdsInputFor(event) && !holdsInputAt(document.activeElement, deepActiveElement())) return;
  const input = heldPaste(event);
  if (!input) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  heldInput.push(input);
}

function isInPaneOfNewPage(target: Element): boolean {
  const documentPath = target
    .closest('[data-ok-activity-host]')
    ?.getAttribute('data-ok-activity-host');
  return (
    !!documentPath &&
    documentPath === pending?.toDocumentPath &&
    !showsAnotherPage(pending.pageId, documentPath, pending.mode)
  );
}

function isInEditorOfNewPage(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && target.isContentEditable && isInPaneOfNewPage(target);
}

function isEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !pending) return false;
  if (claimedTarget?.contains(target) || isInEditorOfNewPage(target)) return true;
  return [pending.fromDocumentPath, pending.toDocumentPath].some((documentPath) => {
    const dom = documentPath ? editingDom(documentPath, pending?.mode ?? null) : null;
    return !!dom && dom.contains(target);
  });
}

function onFocusIn(event: FocusEvent): void {
  if (isPageItself(event.target)) {
    if (pending?.fromDocumentPath && pending.sourceDom)
      pending.reading ||= event.target === readingPaneOf(pending.sourceDom);
    return;
  }
  if (isEditorTarget(event.target)) {
    if (pending?.reading) pending.reading = false;
    queueMicrotask(() => releaseIntoPageAt(document.activeElement));
    return;
  }
  if (pending?.staysInFiles && isFileTree(event.target)) return;
  if (pending?.actionInFlight && isFileTree(event.target)) {
    pending = { ...pending, actionInFlight: false };
    return;
  }
  cancelRenameFocusIntent();
}

function onPointerDown(event: PointerEvent): void {
  if (pressesOpenerAgain(event)) return;
  if (isEditorTarget(event.target)) {
    releaseIntoPageAt(event.target);
    return;
  }
  if (
    event.target instanceof HTMLElement &&
    event.target.matches('[data-testid="editor-scroll-container"]') &&
    isInPaneOfNewPage(event.target)
  ) {
    return;
  }
  cancelRenameFocusIntent();
}

function onNavigationKeyDown(event: KeyboardEvent): void {
  if (isEditorTarget(event.target)) return;
  if (pending?.staysInFiles && isFileTree(event.target)) return;
  if (isPageItself(event.target) && event.key !== 'Tab' && event.key !== 'Escape') return;
  if (
    event.key === 'Tab' ||
    event.key === 'Escape' ||
    event.key.startsWith('Arrow') ||
    event.key === 'Home' ||
    event.key === 'End' ||
    event.key === 'PageUp' ||
    event.key === 'PageDown'
  ) {
    cancelRenameFocusIntent();
  }
}

function onHashChange(): void {
  if (!pending) return;
  const hash = currentRoute();
  const { fromDocumentPath, toDocumentPath, cameFromPath } = pending;
  const openPath = fromDocumentPath ?? cameFromPath;
  if (openPath && hashNamesDocument(hash, openPath)) return;
  if (toDocumentPath !== null && hashNamesDocument(hash, toDocumentPath)) return;
  cancelRenameFocusIntent();
}

function setPending(
  intent: Omit<FocusIntent, 'generation' | 'pageId' | 'unsubscribeRoute'>,
): number {
  cancelRenameFocusIntent();
  const generation = ++nextGeneration;
  pending = {
    ...intent,
    generation,
    pageId: shownPageId(intent.fromDocumentPath, intent.mode),
    unsubscribeRoute: subscribeRoute(onHashChange),
  };
  setTimeout(() => cancelRenameFocusIntent(generation), LONGEST_HOLD_MS);
  heldInput = [];
  orphanedInput = orphanedInput.filter(
    ({ documentPath }) => documentPath !== (intent.toDocumentPath ?? intent.fromDocumentPath),
  );
  lastClaimedMount = null;
  claimedTarget = null;
  claimedFocus = null;
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  installShiftTracker();
  window.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('paste', onPaste, true);
  return generation;
}

export function cancelRenameFocusIntent(expectedGeneration?: number | null): void {
  if (expectedGeneration !== undefined && pending?.generation !== expectedGeneration) return;
  const cancelled = pending;
  pending = null;
  lastClaimedMount = null;
  claimedTarget = null;
  claimedFocus = null;
  document.removeEventListener('focusin', onFocusIn, true);
  document.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('keydown', onKeyDown, true);
  document.removeEventListener('paste', onPaste, true);
  if (!cancelled) return;
  cancelled.unsubscribeRoute();
  settleHeldInput(cancelled);
}

export function cancelOpenPageRename(expectedGeneration?: number | null): void {
  if (pending?.fromDocumentPath !== null) cancelRenameFocusIntent(expectedGeneration);
}

export function dropRenameFocus(generation: number | null): void {
  if (pending?.generation === generation) heldInput = [];
  cancelRenameFocusIntent(generation);
  orphanedInput = orphanedInput.filter((waiting) => waiting.generation !== generation);
}

export function dropTypingForRefusedPage(documentPath: string | null): void {
  if (pending?.opensBeforeItIsMade && pending.toDocumentPath === documentPath)
    dropRenameFocus(pending.generation);
  orphanedInput = orphanedInput.filter(
    (waiting) => !waiting.opensBeforeItIsMade || waiting.documentPath !== documentPath,
  );
}

export function publishRenameFocusIdentity(identity: FocusIdentity): void {
  activeIdentity = identity;
  if (!pending || !identity) return;
  const { fromDocumentPath, toDocumentPath, mode, cameFromPath } = pending;
  if (fromDocumentPath === null) {
    if (identity.documentPath === toDocumentPath) pending = { ...pending, cameFromPath: null };
    else if (identity.documentPath === cameFromPath) return;
  }
  if (
    (mode !== null && identity.mode !== mode) ||
    (identity.documentPath !== fromDocumentPath && identity.documentPath !== toDocumentPath)
  ) {
    cancelRenameFocusIntent();
    return;
  }
  if (mode === null) {
    pending = {
      ...pending,
      mode: identity.mode,
      sourceDom: pending.sourceDom ?? editingDom(fromDocumentPath, identity.mode),
    };
  }
}

export function clearRenameFocusIdentity(): void {
  activeIdentity = null;
  cancelRenameFocusIntent();
}

function modeIn(documentPath: string, before: RenameFocusMode | null): RenameFocusMode | null {
  if (documentEditorKind(documentPath) === 'text') return 'text';
  return before === 'text' ? null : before;
}

function landedAt(intent: FocusIntent, toDocumentPath: string): FocusIntent {
  return {
    ...intent,
    toDocumentPath,
    mode: modeIn(toDocumentPath, intent.mode),
    sourceSelection:
      captureSourceSelection(intent.fromDocumentPath, intent.mode) ?? intent.sourceSelection,
  };
}

export function waitingSelection(
  documentPath: string,
  pageId: string | null,
): RenameSelectionJSON | null {
  if (
    pending?.toDocumentPath !== documentPath ||
    pending.mode !== 'wysiwyg' ||
    pending.sourceSelection?.takenIn !== 'page' ||
    lastClaimedMount !== null ||
    isAnotherPage(pending.pageId, pageId)
  )
    return null;
  const { anchor, head, place } = pending.sourceSelection;
  return { type: 'text', anchor, head, ...(place && { place }) };
}

export function takeWaitingFocusAlong(fromDocumentPath: string, toDocumentPath: string): void {
  if (pending?.toDocumentPath === fromDocumentPath && lastClaimedMount === null)
    pending = landedAt(pending, toDocumentPath);
}

export function beginDomOwnedRenameFocus(
  fromDocumentPath: string,
  toDocumentPath: string,
): number | null {
  if (
    pending?.reason === 'dom-owner' &&
    pending.toDocumentPath === fromDocumentPath &&
    lastClaimedMount === null
  ) {
    const snapshot = peekRenameSnapshot(fromDocumentPath);
    if (snapshot !== null && listedDocumentEditorKind(toDocumentPath) === 'markdown') {
      clearRenameSnapshot(fromDocumentPath);
      storeRenameSnapshot(toDocumentPath, snapshot);
    }
    pending = { ...landedAt(pending, toDocumentPath), fromDocumentPath };
    return pending.generation;
  }
  if (pending?.reason === 'explicit-ui' && pending.fromDocumentPath === fromDocumentPath) {
    pending = landedAt(pending, toDocumentPath);
    return pending.generation;
  }
  if (pending?.fromDocumentPath === null) {
    moveCreatedFileFocus(fromDocumentPath, toDocumentPath);
    return null;
  }
  cancelRenameFocusIntent();
  if (
    activeIdentity?.documentPath !== fromDocumentPath ||
    !containsFocus(fromDocumentPath, activeIdentity.mode)
  ) {
    return null;
  }
  return setPending({
    fromDocumentPath,
    toDocumentPath,
    mode: activeIdentity.mode,
    reason: 'dom-owner',
    actionInFlight: false,
    sourceSelection: captureSelection(fromDocumentPath, activeIdentity.mode),
    sourceDom: editingDom(fromDocumentPath, activeIdentity.mode),
  });
}

export function isExplicitRenameOf(fromDocumentPath: string): boolean {
  return pending?.reason === 'explicit-ui' && pending.fromDocumentPath === fromDocumentPath;
}

export function beginExplicitRenameFocus(
  fromDocumentPath: string,
  staysInFiles = false,
): number | null {
  cancelRenameFocusIntent();
  if (activeIdentity && activeIdentity.documentPath !== fromDocumentPath) return null;
  const mode = activeIdentity?.mode ?? null;
  const sourceDom = editingDom(fromDocumentPath, mode);
  const pane = sourceDom && readingPaneOf(sourceDom);
  const surface = mode === 'text' ? 'source' : mode;
  const wouldTypeOutOfSight = surface !== null && !caretPlaceIsInSight(fromDocumentPath, surface);
  return setPending({
    reading: !!pane && (readingPanes.has(pane) || wouldTypeOutOfSight),
    fromDocumentPath,
    staysInFiles,
    toDocumentPath: null,
    mode,
    reason: 'explicit-ui',
    actionInFlight: true,
    sourceSelection: null,
    sourceDom,
  });
}

function pageLeftFor(documentPath: string): string | null {
  const addressed = docPathFromHash(currentRoute());
  if (addressed !== null && addressed !== documentPath) return addressed;
  return activeIdentity?.documentPath ?? null;
}

export function beginCreatedFileFocus(
  documentPath: string,
  { opensBeforeItIsMade = false } = {},
): number | null {
  if (!takesTyping(documentPath)) return null;
  return setPending({
    opensBeforeItIsMade,
    cameFromPath: pageLeftFor(documentPath),
    fromDocumentPath: null,
    toDocumentPath: documentPath,
    mode: modeIn(documentPath, null),
    reason: 'explicit-ui',
    actionInFlight: true,
    sourceSelection: null,
    sourceDom: controlAt(document.activeElement),
  });
}

export function moveCreatedFileFocus(fromPath: string, toPath: string): void {
  if (pending?.fromDocumentPath === null) {
    if (pending.toDocumentPath === fromPath) pending = { ...pending, toDocumentPath: toPath };
    if (pending.cameFromPath === fromPath) pending = { ...pending, cameFromPath: toPath };
  }
  orphanedInput = orphanedInput.map((waiting) =>
    waiting.documentPath === fromPath ? { ...waiting, documentPath: toPath } : waiting,
  );
}

export function resolveExplicitRenameFocus(
  renamed: readonly RenamedDocMapping[],
  expectedGeneration?: number | null,
): void {
  if (pending?.reason !== 'explicit-ui') return;
  if (expectedGeneration !== undefined && pending.generation !== expectedGeneration) return;
  const target = renamed.find((entry) => entry.fromPath === pending?.fromDocumentPath)?.toPath;
  if (!target) {
    cancelRenameFocusIntent();
    return;
  }
  pending = { ...landedAt(pending, target), actionInFlight: false };
}

export function claimRenameFocus(
  documentPath: string,
  mode: RenameFocusMode,
  eligible: boolean,
  mount: object,
  target: HTMLElement,
  settled: boolean,
  focus: () => void,
  pageId: string | null = shownPageId(documentPath, mode),
): boolean {
  if (target.isConnected) deliverOrphanedInput(documentPath, mode, eligible, pageId);
  if (
    !eligible ||
    !target.isConnected ||
    !pending ||
    pending.toDocumentPath !== documentPath ||
    pending.mode !== mode ||
    isAnotherPage(pending.pageId, pageId) ||
    activeIdentity?.documentPath !== documentPath ||
    activeIdentity.mode !== mode
  ) {
    return false;
  }
  if (pending.staysInFiles && isFileTree(document.activeElement)) {
    restoreSelection(documentPath, mode, pending.sourceSelection);
    cancelRenameFocusIntent(pending.generation);
    return false;
  }
  if (pending.reading) {
    if (!settled) return false;
    const pane = readingPaneOf(target);
    cancelRenameFocusIntent(pending.generation);
    focusPageForReading(pane);
    return document.activeElement === pane;
  }
  if (lastClaimedMount === mount) {
    if (!settled) return false;
    claimedTarget = target;
    claimedFocus = focus;
    const hasFocus = target.contains(document.activeElement);
    if (!hasFocus) focus();
    if (target.contains(document.activeElement)) releaseHeldInput(documentPath, mode);
    return !hasFocus;
  }
  lastClaimedMount = mount;
  claimedTarget = target;
  claimedFocus = focus;
  if (!target.contains(document.activeElement))
    restoreSelection(documentPath, mode, pending.sourceSelection);
  if (pending.fromDocumentPath === null)
    pending.sourceSelection ??= captureSourceSelection(documentPath, mode);
  focus();
  if (target.contains(document.activeElement)) releaseHeldInput(documentPath, mode);
  return true;
}

function isVisibleEditorTarget(target: HTMLElement): boolean {
  for (let element: HTMLElement | null = target; element; element = element.parentElement) {
    if (element.hidden) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

export function finishRenameFocus(mount: object, target: HTMLElement): void {
  const generation = pending?.generation;
  if (!generation || lastClaimedMount !== mount || claimedTarget !== target) return;
  queueMicrotask(() => {
    if (
      pending?.generation !== generation ||
      lastClaimedMount !== mount ||
      claimedTarget !== target ||
      !target.isConnected ||
      !isVisibleEditorTarget(target)
    ) {
      return;
    }
    if (!target.contains(document.activeElement)) claimedFocus?.();
    if (
      !target.contains(document.activeElement) ||
      !pending?.toDocumentPath ||
      pending.mode === null
    ) {
      return;
    }
    releaseHeldInput(pending.toDocumentPath, pending.mode);
    cancelRenameFocusIntent(generation);
  });
}
