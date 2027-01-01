import type { Editor } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import {
  type Dispatch,
  type Ref,
  type SetStateAction,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import {
  commentFindTexts,
  requestCommentFindScroll,
  showCommentFindMatches,
  wasCommentFindMatchRevealed,
} from '@/comments/comment-find';
import { useCommentsAvailable } from '@/comments/provider';
import { revealComments } from '@/comments/reveal-queue';
import { useCommentThreads } from '@/comments/v1-store';
import { forgetViewUsedLast } from '@/components/editor-destination-focus';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import { getDiagramFind, getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
import { focusPageForReading } from '@/editor/document-scrollports';
import { getEditorPageId, subscribeEditorPageId } from '@/editor/extensions/doc-context';
import { getFullPageCmEntryForDoc } from '@/editor/full-page-cm-views';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { DIAGNOSTIC_PAGE, noteFindForDiagnostics } from '@/lib/local-diagnostics/page-lifecycle';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { mark } from '@/lib/perf/mark';
import { changedRangeIsOnScreen } from '../agent-follow-scroll';
import { editorScrollContainerOf } from '../editor-cache';
import { headerHeightOverBodyRow } from '../frozen-header-geometry';
import { revealEditorTarget } from '../reveal-editor-target';
import { claimScrollerForNavigation, runScrollNavigation } from '../scroll-restore-coordination';
import { editorVisibleBand, scrollportVisibleBand } from '../utils/editor-visible-region';
import { getEditorView } from '../utils/get-editor-view';
import { revealDiagramLabel } from './DiagramFind';
import { diagramRange } from './diagram-text';
import { FindReplaceBar } from './FindReplaceBar';
import {
  EMPTY_FIND_STATE,
  type FindCommentText,
  type FindMatch,
  findMatchParts,
} from './find-types';
import { getFindReplaceState, isSelectionPlacedByFind } from './tiptap-find-replace-extension';

export interface FindReplaceHandle {
  openFind(documentPath: string): void;
}

export interface FindReplaceCover {
  readonly host: HTMLElement;
  readonly onPageMatch: () => void;
  readonly onFindClose: () => void;
}

interface FindReplaceControllerProps {
  ref?: Ref<FindReplaceHandle>;
  activePath: string | null;
  isSourceMode: boolean;
  cover?: FindReplaceCover | null;
}

interface FindReplaceUiState {
  open: boolean;
  replaceOpen: boolean;
  query: string;
  replacement: string;
  caseSensitive: boolean;
  wholeWord: boolean;
}

type MatchVisit = 'newWords' | 'unseen' | 'seen';

interface MatchSummary {
  current: number;
  total: number;
  replaceable: boolean;
  inComment: boolean;
  context?: string;
}

const EMPTY_MATCH_SUMMARY: MatchSummary = {
  current: 0,
  total: 0,
  replaceable: false,
  inComment: false,
};
const NO_COMMENTS: readonly FindCommentText[] = [];
const MAX_SELECTION_PREFILL_LENGTH = 120;
const FIND_QUERY_DISPATCH_DELAY_MS = 100;
const LINE_PX = 24;

function useActiveEditor(activePath: string | null): Editor | null {
  return useSyncExternalStore(
    subscribeEditorRegistry,
    () => (activePath ? getEditorForDoc(activePath) : null),
    () => null,
  );
}

function useEditorPageId(editor: Editor | null): string | null {
  return useSyncExternalStore(
    (listener) => (editor === null ? () => {} : subscribeEditorPageId(editor, listener)),
    () => (editor === null ? null : getEditorPageId(editor)),
    () => null,
  );
}

function useFindCommentTexts(editor: Editor | null, open: boolean): readonly FindCommentText[] {
  const available = useCommentsAvailable();
  const pageId = useEditorPageId(editor);
  const reads = open && available && pageId !== null;
  const snapshot = useCommentThreads(pageId, { enabled: reads });
  return reads ? commentFindTexts(snapshot.threads) : NO_COMMENTS;
}

function selectedTextForFind(editor: Editor | null): string | null {
  if (!editor || editor.isDestroyed) return null;
  const { from, to, empty } = editor.state.selection;
  if (empty) return null;
  const text = editor.state.doc.textBetween(from, to, '\n', '\n').trim();
  if (text.length === 0 || text.length > MAX_SELECTION_PREFILL_LENGTH) return null;
  if (text.includes('\n')) return null;
  return text;
}

function matchSummaryFromEditor(editor: Editor): MatchSummary {
  const pluginState = getFindReplaceState(editor.state);
  const active = pluginState.matches[pluginState.activeIndex];
  return {
    current: pluginState.matches.length === 0 ? 0 : pluginState.activeIndex + 1,
    total: pluginState.matches.length,
    replaceable: pluginState.matches.some((match) => match.target === 'text'),
    inComment: active?.target === 'comment',
    context: active?.target === 'diagram' ? active.caption : undefined,
  };
}

type FindQuery = Pick<FindReplaceUiState, 'query' | 'caseSensitive' | 'wholeWord'> & {
  comments: readonly FindCommentText[];
};

function dispatchFindQuery(
  editor: Editor,
  { query, caseSensitive, wholeWord, comments }: FindQuery,
) {
  const current = getFindReplaceState(editor.state);
  const activeIndex = current.query === query ? current.activeIndex : 0;
  const docSize = editor.state.doc.content.size;
  const finished =
    query === '' ? null : noteFindForDiagnostics({ queryLength: query.length, docSize });
  const startTime = performance.now();
  editor.commands.setFindQuery(query, {
    options: { caseSensitive, wholeWord },
    activeIndex,
    comments,
  });
  const duration = performance.now() - startTime;
  if (finished === null) return;
  const matches = getFindReplaceState(editor.state).matches.length;
  finished(matches);
  mark(
    'ok/find/query',
    {
      source: 'editor',
      page: DIAGNOSTIC_PAGE,
      queryLength: query.length,
      matches,
      docSize,
      caseSensitive,
      wholeWord,
    },
    { startTime, duration },
  );
}

function isSameMatchSummary(a: MatchSummary, b: MatchSummary): boolean {
  return (
    a.current === b.current &&
    a.total === b.total &&
    a.replaceable === b.replaceable &&
    a.inComment === b.inComment &&
    a.context === b.context
  );
}

function openFindForEditor(
  editor: Editor | null,
  replaceOpen: boolean,
  setFindState: Dispatch<SetStateAction<FindReplaceUiState>>,
): void {
  const selectedText = selectedTextForFind(editor);
  flushSync(() => {
    setFindState((prev) => ({
      ...prev,
      open: true,
      replaceOpen,
      query: selectedText ?? prev.query,
    }));
  });
}

function isInSourceBlock($pos: ResolvedPos): boolean {
  return $pos.parent.type.name === 'rawMdxFallback';
}

type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;

function markedByBrowser(): Box[] {
  const marked = document.getSelection();
  return marked?.rangeCount ? [...marked.getRangeAt(0).getClientRects()] : [];
}

function boxesBetween(view: EditorView, from: number, to: number): Box[] {
  if (isInSourceBlock(view.state.doc.resolve(from))) return markedByBrowser();
  if (from === to) return [view.coordsAtPos(from)];
  const range = document.createRange();
  const [start, end] = [view.domAtPos(from), view.domAtPos(to)];
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return [...range.getClientRects()];
}

function isPartInSight(element: Element, box: Box, pane: Box): boolean {
  const left = Math.max(box.left, pane.left);
  const right = Math.min(box.right, pane.right);
  const top = Math.max(box.top, pane.top);
  const bottom = Math.min(box.bottom, pane.bottom);
  const isEnough = (shown: number, whole: number) => shown >= Math.min(whole, LINE_PX) / 2;
  if (!isEnough(right - left, box.right - box.left)) return false;
  if (!isEnough(bottom - top, box.bottom - box.top)) return false;
  return [left + 1, (left + right) / 2, right - 1].some((x) =>
    [top + 1, (top + bottom) / 2, bottom - 1].some((y) =>
      element.contains(document.elementFromPoint(x, y)),
    ),
  );
}

function isSelectionInSight(view: EditorView): boolean {
  const scroller = editorScrollContainerOf(view.dom);
  if (scroller === null) return true;
  const { left, right } = scroller.getBoundingClientRect();
  const pane = { left, right, ...scrollportVisibleBand(scroller) };
  const { doc, selection } = view.state;
  const rim = selection instanceof CellSelection ? 1 : 0;
  const blocks: { pos: number; isWhole: boolean; start: number; stop: number }[] = [];
  for (const { $from, $to } of selection.ranges) {
    const [from, to] = [$from.pos - rim, $to.pos + rim];
    doc.nodesBetween(from, to, (node, pos) => {
      const end = pos + node.nodeSize;
      const isWhole = from <= pos && end <= to;
      if (!isWhole && !node.isTextblock) return true;
      blocks.push({ pos, isWhole, start: Math.max(from, pos + 1), stop: Math.min(to, end - 1) });
      return false;
    });
  }
  const marked = blocks.filter(({ isWhole, start, stop }) => isWhole || start < stop);
  return (marked.length > 0 ? marked : blocks).some(({ pos, isWhole, start, stop }) => {
    const element = view.nodeDOM(pos);
    if (!(element instanceof Element)) return false;
    const boxes = isWhole ? [element.getBoundingClientRect()] : boxesBetween(view, start, stop);
    return boxes.some((box) => isPartInSight(element, box, pane));
  });
}

function closeFindForEditor(
  editor: Editor | null,
  setFindState: Dispatch<SetStateAction<FindReplaceUiState>>,
  setMatchSummary: Dispatch<SetStateAction<MatchSummary>>,
  cover: FindReplaceCover | null,
): void {
  const findHadFocus = document.activeElement?.closest('[data-find-overlay]') != null;
  flushSync(() => setFindState((prev) => ({ ...prev, open: false })));
  setMatchSummary(EMPTY_MATCH_SUMMARY);
  if (editor && !editor.isDestroyed) {
    editor.commands.clearFindMatches();
    const view = getEditorView(editor);
    const { selection, tr } = editor.state;
    const isInSource = isInSourceBlock(selection.$head);
    if (isInSource) {
      view?.focus();
      editor.emit('selectionUpdate', { editor, transaction: tr });
    }
    const isOwnCursor = selection.empty && !isSelectionPlacedByFind(editor.state);
    if (view && !isOwnCursor && !isSelectionInSight(view))
      focusPageForReading(editorScrollContainerOf(view.dom));
    else if (!isInSource) view?.focus();
  }
  if (findHadFocus) cover?.onFindClose();
}

function focusAndSelect(input: HTMLInputElement | null): void {
  input?.focus();
  input?.select();
}

function controlsOf(bar: HTMLElement | null): HTMLElement[] {
  return bar === null ? [] : [...bar.querySelectorAll<HTMLElement>('input, button')];
}

function matchElement(view: EditorView, match: FindMatch | undefined): Element | null {
  const part = match && findMatchParts(match)[0];
  if (part === undefined) return null;
  if (part.target === 'text') return view.domAtPos(part.from, 1).node.parentElement;
  if (part.target === 'diagram')
    return diagramRange(part.runs, part.start, part.end)?.startContainer.parentElement ?? null;
  const dom = view.nodeDOM(part.from);
  if (!(dom instanceof Element)) return null;
  return part.target === 'prop' ? dom.querySelector(`[data-find-prop="${part.prop}"]`) : dom;
}

function isInSight(element: Element | null, band: { top: number; bottom: number }): boolean {
  const line = element?.getClientRects()[0];
  if (!element || !line || line.top < band.top || line.bottom > band.bottom) return false;
  return element.contains(
    document.elementFromPoint(line.left + line.width / 2, line.top + line.height / 2),
  );
}

function startsAbove(element: Element | null, band: { top: number }): boolean {
  let drawn = element;
  while (drawn && drawn.getClientRects().length === 0) drawn = drawn.parentElement;
  return drawn !== null && drawn.getClientRects()[0].top < band.top;
}

function standOnMatchInSight(editor: Editor): boolean {
  const view = getEditorView(editor);
  if (!view) return false;
  const { from, to } = view.state.selection;
  const band = editorVisibleBand(editor, from);
  const blocks = [...view.dom.children].filter((block) =>
    changedRangeIsOnScreen(block.getBoundingClientRect(), band),
  );
  if (blocks[0] === undefined) return false;
  const blockBelow = blocks.at(-1)?.nextElementSibling;
  const start = view.posAtDOM(blocks[0], 0) - 1;
  const end = blockBelow ? view.posAtDOM(blockBelow, 0) : view.state.doc.content.size;
  const { matches, activeIndex } = getFindReplaceState(editor.state);
  const places = matches.map((match) => (match.target === 'comment' ? Number.NaN : match.from));
  const inSight = places.flatMap((place, index) =>
    place >= start && place < end && isInSight(matchElement(view, matches[index]), band)
      ? [index]
      : [],
  );
  const index =
    inSight.find((index) => places[index] >= from && places[index] < to) ??
    inSight[0] ??
    places.findIndex(
      (place, index) => place >= start && !startsAbove(matchElement(view, matches[index]), band),
    );
  if (index !== -1 && index !== activeIndex) editor.commands.setActiveFindIndex(index);
  return inSight.length > 0;
}

function standOnShownMatch(editor: Editor, cover: FindReplaceCover | null): boolean {
  const { matches, activeIndex } = getFindReplaceState(editor.state);
  if (matches[activeIndex]?.target === 'comment') return wasCommentFindMatchRevealed();
  return cover === null && standOnMatchInSight(editor);
}

function showMatchOfNewWords(
  editor: Editor,
  documentPath: string,
  cover: FindReplaceCover | null,
): boolean {
  const isShown = standOnShownMatch(editor, cover);
  const view = getEditorView(editor);
  const { matches, activeIndex } = getFindReplaceState(editor.state);
  const element = view && cover === null ? matchElement(view, matches[activeIndex]) : null;
  if (!element?.checkVisibility()) return isShown;
  const didScroll = runScrollNavigation(documentPath, 'find-match', () =>
    scrollMatchIntoView(editor, element, isShown ? 'nearest' : 'center'),
  );
  return isShown || didScroll;
}

function revealMatch(editor: Editor, position: number): void {
  const view = getEditorView(editor);
  if (!view) return;
  const { node } = view.domAtPos(position);
  revealEditorTarget(node, view.dom);
}

function showActiveFindMatch(
  editor: Editor,
  documentPath: string,
  cover: FindReplaceCover | null,
  action: 'step' | 'replace' | 'replaceAll',
): MatchVisit {
  if (editor.isDestroyed) return 'unseen';
  forgetViewUsedLast(documentPath);
  const { matches, activeIndex } = getFindReplaceState(editor.state);
  const match = matches[activeIndex];
  if (match?.target === 'comment') {
    if (action !== 'step') return 'unseen';
    revealComments('doc');
    requestCommentFindScroll();
    return 'seen';
  }
  if (match && action !== 'replaceAll') {
    claimScrollerForNavigation(documentPath, 'find-match');
    revealMatch(editor, match.from);
  }
  cover?.onPageMatch();
  scrollActiveFindMatchIntoView(editor);
  return match && action !== 'replaceAll' ? 'seen' : 'unseen';
}

function depthInSourceBox(editor: Editor): number | undefined {
  const { matches, activeIndex } = getFindReplaceState(editor.state);
  const match = matches[activeIndex];
  if (match?.target !== 'text') return undefined;
  const { parent, parentOffset } = editor.state.doc.resolve(match.from);
  if (parent.type.name !== 'rawMdxFallback') return undefined;
  const linesDown = parent.textBetween(0, parentOffset).split('\n').length - 0.5;
  return linesDown / parent.textContent.split('\n').length;
}

function scrollMatchIntoView(editor: Editor, match: Element, block: 'center' | 'nearest'): void {
  const depth = depthInSourceBox(editor);
  const box = depth === undefined ? null : match.closest<HTMLElement>('.ok-find-match-active');
  if (depth === undefined || box === null) {
    const { matches, activeIndex } = getFindReplaceState(editor.state);
    const current = matches[activeIndex];
    if (current?.target === 'diagram') {
      const range = diagramRange(current.runs, current.start, current.end);
      if (range) revealDiagramLabel(range);
      match = match.closest('.ok-mermaid-svg') ?? match;
    }
    const pane = editorScrollContainerOf(match);
    const pinnedHeader = block === 'center' ? headerHeightOverBodyRow(match) : 0;
    pane?.style.setProperty('scroll-padding-top', `${pinnedHeader}px`);
    match.scrollIntoView({ block, inline: 'nearest', behavior: 'auto' });
    pane?.style.removeProperty('scroll-padding-top');
    return;
  }
  const { height } = box.getBoundingClientRect();
  box.style.scrollMarginBlock = `${-depth * height}px ${(depth - 1) * height}px`;
  box.scrollIntoView({ block, inline: 'nearest', behavior: 'auto' });
  box.style.removeProperty('scroll-margin-block');
}

function scrollActiveFindMatchIntoView(editor: Editor | null): void {
  if (!editor || editor.isDestroyed || typeof window === 'undefined') return;

  window.requestAnimationFrame(() => {
    if (editor.isDestroyed) return;

    const view = getEditorView(editor);
    if (!view) return;

    const { matches, activeIndex } = getFindReplaceState(editor.state);
    const activeMatch =
      matches[activeIndex]?.target === 'diagram'
        ? matchElement(view, matches[activeIndex])
        : view.dom.querySelector(
            '.ok-find-match-active:not([data-search-hit]), .ok-find-atom-match-active, .ok-find-prop-match-active [data-find-prop]',
          );
    if (activeMatch) scrollMatchIntoView(editor, activeMatch, 'center');
  });
}

export function FindReplaceController({
  ref,
  activePath,
  isSourceMode,
  cover = null,
}: FindReplaceControllerProps) {
  const coverHost = cover?.host ?? null;
  const editor = useActiveEditor(activePath);
  const kind = useDocumentEditorKind(activePath);
  const diagramPath = kind === 'mermaid' && !isSourceMode ? activePath : null;
  const openDiagram = useSyncExternalStore(
    subscribeEditorRegistry,
    () => (diagramPath ? getDiagramFind(diagramPath) : undefined),
    () => undefined,
  );
  const [requestedDiagram, setRequestedDiagram] = useState<string | null>(null);
  function requestDiagramFind() {
    if (!diagramPath) return;
    if (!cover && openDiagram) return openDiagram();
    setRequestedDiagram(diagramPath);
    cover?.onPageMatch();
  }
  const requestFromKeyboard = useEffectEvent(requestDiagramFind);
  useLayoutEffect(() => {
    if (!requestedDiagram) return;
    if (requestedDiagram !== diagramPath) {
      setRequestedDiagram(null);
      return;
    }
    if (cover || !openDiagram) return;
    setRequestedDiagram(null);
    openDiagram();
  }, [cover, diagramPath, openDiagram, requestedDiagram]);
  const barRef = useRef<HTMLDivElement | null>(null);
  const focusedControlRef = useRef(-1);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const previousEditorRef = useRef<Editor | null>(null);
  const previousPathRef = useRef<string | null>(activePath);
  const visitRef = useRef<MatchVisit>('unseen');
  const [findState, setFindState] = useState<FindReplaceUiState>({
    open: false,
    replaceOpen: false,
    query: '',
    replacement: '',
    caseSensitive: false,
    wholeWord: false,
  });
  const [matchSummary, setMatchSummary] = useState<MatchSummary>(EMPTY_MATCH_SUMMARY);
  const findComments = useFindCommentTexts(editor, findState.open && !isSourceMode);

  useEffect(() => {
    if (previousPathRef.current === activePath) return;
    previousPathRef.current = activePath;
    visitRef.current = 'unseen';
  }, [activePath]);

  useEffect(() => {
    const previousEditor = previousEditorRef.current;
    if (previousEditor && previousEditor !== editor && !previousEditor.isDestroyed) {
      previousEditor.commands.clearFindMatches();
    }
    previousEditorRef.current = editor;
  }, [editor]);

  useLayoutEffect(() => {
    void coverHost;
    if (!findState.open) {
      focusedControlRef.current = -1;
      return;
    }
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body) return;
    const control = controlsOf(barRef.current)[focusedControlRef.current];
    (control?.matches(':enabled') ? control : findInputRef.current)?.focus();
  }, [coverHost, findState.open]);

  useLayoutEffect(() => {
    void matchSummary;
    const control = controlsOf(barRef.current)[focusedControlRef.current];
    if (control?.matches(':disabled')) findInputRef.current?.focus();
  }, [matchSummary]);

  useEffect(() => {
    if (!findState.open || (!isSourceMode && !diagramPath)) return;
    setFindState((prev) => ({ ...prev, open: false }));
  }, [findState.open, isSourceMode, diagramPath]);

  const lookAtMatches = useEffectEvent((editor: Editor) => {
    if (visitRef.current === 'seen' || activePath === null) return;
    const isShown =
      visitRef.current === 'newWords'
        ? showMatchOfNewWords(editor, activePath, cover)
        : standOnShownMatch(editor, cover);
    visitRef.current = isShown ? 'seen' : 'unseen';
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setMatchSummary(EMPTY_MATCH_SUMMARY);
      return;
    }

    if (!findState.open || isSourceMode) {
      visitRef.current = 'unseen';
      editor.commands.clearFindMatches();
      setMatchSummary(EMPTY_MATCH_SUMMARY);
      return;
    }

    const handle = window.setTimeout(() => {
      if (editor.isDestroyed) return;
      dispatchFindQuery(editor, {
        query: findState.query,
        caseSensitive: findState.caseSensitive,
        wholeWord: findState.wholeWord,
        comments: findComments,
      });
      lookAtMatches(editor);

      const nextSummary = matchSummaryFromEditor(editor);
      setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
    }, FIND_QUERY_DISPATCH_DELAY_MS);

    return () => window.clearTimeout(handle);
  }, [
    editor,
    findState.open,
    findState.query,
    findState.caseSensitive,
    findState.wholeWord,
    findComments,
    isSourceMode,
  ]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || !findState.open || isSourceMode) return;
    showCommentFindMatches(getFindReplaceState(editor.state));
    const onTransaction = () => {
      const pluginState = getFindReplaceState(editor.state);
      showCommentFindMatches(pluginState);
      const nextSummary = matchSummaryFromEditor(editor);
      setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
    };
    const page = getEditorView(editor)?.dom;
    function onDiagramFind(event: FocusEvent) {
      if (
        event.target instanceof Element &&
        event.target.closest('.ok-mermaid-svg [data-find-overlay]')
      ) {
        setFindState((prev) => ({ ...prev, open: false }));
      }
    }
    page?.addEventListener('focusin', onDiagramFind);
    editor.on('transaction', onTransaction);
    return () => {
      page?.removeEventListener('focusin', onDiagramFind);
      editor.off('transaction', onTransaction);
      showCommentFindMatches(EMPTY_FIND_STATE);
    };
  }, [editor, findState.open, isSourceMode]);

  function applyFindQueryToEditor(): boolean {
    if (!editor || editor.isDestroyed) return false;
    dispatchFindQuery(editor, { ...findState, comments: findComments });
    return true;
  }

  function syncSummaryFromEditor() {
    if (!editor || editor.isDestroyed) return;
    const nextSummary = matchSummaryFromEditor(editor);
    setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
  }

  function searchFor(words: Partial<FindReplaceUiState>) {
    visitRef.current = 'newWords';
    setFindState((prev) => ({ ...prev, ...words }));
  }

  function step(previous: boolean) {
    if (!editor || editor.isDestroyed || activePath === null) return;
    applyFindQueryToEditor();
    const isNew = visitRef.current === 'newWords';
    const isShown =
      visitRef.current === 'seen' ||
      !!getFindReplaceState(editor.state).pendingDiagram ||
      standOnShownMatch(editor, cover);
    const didSelect = previous
      ? editor.commands.selectPreviousFindMatch()
      : isShown && !isNew
        ? editor.commands.selectNextFindMatch()
        : editor.commands.selectCurrentFindMatch();
    if (didSelect) visitRef.current = showActiveFindMatch(editor, activePath, cover, 'step');
    syncSummaryFromEditor();
  }

  const stepFromKeyboard = useEffectEvent(step);
  function closeFind() {
    closeFindForEditor(editor, setFindState, setMatchSummary, cover);
  }
  const closeFindFromKeyboard = useEffectEvent(closeFind);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!activePath || isSourceMode || event.defaultPrevented) return;
      const replace = matchesKeyboardShortcut(event, 'replace');
      if (replace || matchesKeyboardShortcut(event, 'find')) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        if (diagramPath) {
          if (!replace) requestFromKeyboard();
          return;
        }
        if (!findState.open) openFindForEditor(editor, replace, setFindState);
        else if (replace) setFindState((prev) => ({ ...prev, replaceOpen: true }));
        focusAndSelect(findInputRef.current);
        return;
      }

      if (findState.open) {
        const isFindNext = matchesKeyboardShortcut(event, 'find-next');
        const isFindPrevious = matchesKeyboardShortcut(event, 'find-previous');
        if (isFindNext || isFindPrevious) {
          if (isOverlayLayerOpen()) return;
          event.preventDefault();
          stepFromKeyboard(isFindPrevious);
          return;
        }
      }

      if (
        event.key === 'Escape' &&
        (findState.open || requestedDiagram) &&
        !isNativeImeCompositionKey(event)
      ) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        if (requestedDiagram) setRequestedDiagram(null);
        else closeFindFromKeyboard();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePath, editor, findState.open, isSourceMode, diagramPath, requestedDiagram]);

  useImperativeHandle(ref, () => ({
    openFind(documentPath) {
      if (documentPath !== activePath) return;
      if (diagramPath) return requestDiagramFind();
      const diagramSource = getDiagramFind(documentPath);
      if (isSourceMode && diagramSource) return diagramSource();
      if (isSourceMode || editor === null) {
        const source = getFullPageCmEntryForDoc(documentPath);
        source?.commands?.openFind(source.view);
        return;
      }
      if (!findState.open) openFindForEditor(editor, false, setFindState);
      focusAndSelect(findInputRef.current);
    },
  }));

  function replaceCurrent() {
    if (!editor || editor.isDestroyed || activePath === null) return;
    applyFindQueryToEditor();
    const didReplace = editor.commands.replaceCurrentFindMatch(findState.replacement);
    if (didReplace) visitRef.current = showActiveFindMatch(editor, activePath, cover, 'replace');
    syncSummaryFromEditor();
  }

  function replaceAll() {
    if (!editor || editor.isDestroyed || activePath === null) return;
    applyFindQueryToEditor();
    const didReplace = editor.commands.replaceAllFindMatches(findState.replacement);
    if (didReplace) visitRef.current = showActiveFindMatch(editor, activePath, cover, 'replaceAll');
    syncSummaryFromEditor();
  }

  if (!findState.open || !activePath || isSourceMode || diagramPath) return null;

  const overlay = (
    <div
      ref={barRef}
      role="presentation"
      data-find-overlay=""
      onFocus={(event) => {
        focusedControlRef.current = controlsOf(event.currentTarget).indexOf(event.target);
      }}
      onBlur={() => {
        focusedControlRef.current = -1;
      }}
      className={
        coverHost === null
          ? 'editor-content-aligned z-30 flex min-h-11 flex-col px-2 pt-2'
          : 'shrink-0 px-2 pb-2'
      }
    >
      <div className="@container flex min-h-0 justify-end">
        <FindReplaceBar
          findInputRef={findInputRef}
          query={findState.query}
          replace={{
            value: findState.replacement,
            open: findState.replaceOpen,
            enabled: matchSummary.replaceable,
            onChange: (replacement) => setFindState((prev) => ({ ...prev, replacement })),
            onOpenChange: (replaceOpen) => setFindState((prev) => ({ ...prev, replaceOpen })),
            current: replaceCurrent,
            all: replaceAll,
          }}
          caseSensitive={findState.caseSensitive}
          wholeWord={findState.wholeWord}
          current={matchSummary.current}
          total={matchSummary.total}
          inComment={matchSummary.inComment}
          context={matchSummary.context}
          onQueryChange={(query) => searchFor({ query })}
          onCaseSensitiveChange={(caseSensitive) => searchFor({ caseSensitive })}
          onWholeWordChange={(wholeWord) => searchFor({ wholeWord })}
          onNext={() => step(false)}
          onPrevious={() => step(true)}
          onClose={closeFind}
        />
      </div>
    </div>
  );
  return coverHost === null ? overlay : createPortal(overlay, coverHost);
}
