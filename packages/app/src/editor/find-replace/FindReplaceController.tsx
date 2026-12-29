import type { Editor } from '@tiptap/core';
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
import { getEditorForDoc, subscribeEditorRegistry } from '@/editor/active-editor';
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
import { editorVisibleBand } from '../utils/editor-visible-region';
import { getEditorView } from '../utils/get-editor-view';
import { FindReplaceBar } from './FindReplaceBar';
import {
  EMPTY_FIND_STATE,
  type FindCommentText,
  type FindMatch,
  findMatchParts,
} from './find-types';
import { getFindReplaceState } from './tiptap-find-replace-extension';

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
  activeIndex: number;
}

type MatchVisit = 'newWords' | 'unseen' | 'seen';

interface MatchSummary {
  current: number;
  total: number;
  replaceable: boolean;
  inComment: boolean;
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
  return {
    current: pluginState.matches.length === 0 ? 0 : pluginState.activeIndex + 1,
    total: pluginState.matches.length,
    replaceable: pluginState.matches.some((match) => match.target === 'text'),
    inComment: pluginState.matches[pluginState.activeIndex]?.target === 'comment',
  };
}

type FindQuery = Pick<FindReplaceUiState, 'query' | 'caseSensitive' | 'wholeWord'> & {
  comments: readonly FindCommentText[];
};

function dispatchFindQuery(
  editor: Editor,
  { query, caseSensitive, wholeWord, comments }: FindQuery,
  activeIndex: number,
) {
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
    a.inComment === b.inComment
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
      activeIndex: 0,
    }));
  });
}

function closeFindForEditor(
  editor: Editor | null,
  setFindState: Dispatch<SetStateAction<FindReplaceUiState>>,
  setMatchSummary: Dispatch<SetStateAction<MatchSummary>>,
  cover: FindReplaceCover | null,
): void {
  const findHadFocus = document.activeElement?.closest('[data-find-overlay]') != null;
  if (editor && !editor.isDestroyed) {
    editor.commands.clearFindMatches();
    getEditorView(editor)?.focus();
    const { selection, tr } = editor.state;
    if (selection.$head.parent.type.name === 'rawMdxFallback')
      editor.emit('selectionUpdate', { editor, transaction: tr });
  }
  setFindState((prev) => ({ ...prev, open: false, activeIndex: 0 }));
  setMatchSummary(EMPTY_MATCH_SUMMARY);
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

    const activeMatch = view.dom.querySelector(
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
  const barRef = useRef<HTMLDivElement | null>(null);
  const focusedControlRef = useRef(-1);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const previousEditorRef = useRef<Editor | null>(null);
  const previousPathRef = useRef<string | null>(activePath);
  const activeIndexRef = useRef(0);
  const visitRef = useRef<MatchVisit>('unseen');
  const [findState, setFindState] = useState<FindReplaceUiState>({
    open: false,
    replaceOpen: false,
    query: '',
    replacement: '',
    caseSensitive: false,
    wholeWord: false,
    activeIndex: 0,
  });
  const [matchSummary, setMatchSummary] = useState<MatchSummary>(EMPTY_MATCH_SUMMARY);
  const findComments = useFindCommentTexts(editor, findState.open && !isSourceMode);

  useEffect(() => {
    if (previousPathRef.current === activePath) return;
    previousPathRef.current = activePath;
    visitRef.current = 'unseen';
    setFindState((prev) => ({ ...prev, activeIndex: 0 }));
  }, [activePath]);

  useEffect(() => {
    activeIndexRef.current = findState.activeIndex;
  }, [findState.activeIndex]);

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
    if (!findState.open || !isSourceMode) return;
    setFindState((prev) => ({ ...prev, open: false, activeIndex: 0 }));
  }, [findState.open, isSourceMode]);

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
      dispatchFindQuery(
        editor,
        {
          query: findState.query,
          caseSensitive: findState.caseSensitive,
          wholeWord: findState.wholeWord,
          comments: findComments,
        },
        activeIndexRef.current,
      );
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
      setFindState((prev) =>
        prev.activeIndex === pluginState.activeIndex
          ? prev
          : { ...prev, activeIndex: pluginState.activeIndex },
      );
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
      showCommentFindMatches(EMPTY_FIND_STATE);
    };
  }, [editor, findState.open, isSourceMode]);

  function applyFindQueryToEditor(): boolean {
    if (!editor || editor.isDestroyed) return false;
    dispatchFindQuery(editor, { ...findState, comments: findComments }, activeIndexRef.current);
    return true;
  }

  function syncSummaryFromEditor() {
    if (!editor || editor.isDestroyed) return;
    const pluginState = getFindReplaceState(editor.state);
    const nextSummary = matchSummaryFromEditor(editor);
    setMatchSummary((prev) => (isSameMatchSummary(prev, nextSummary) ? prev : nextSummary));
    setFindState((prev) =>
      prev.activeIndex === pluginState.activeIndex
        ? prev
        : { ...prev, activeIndex: pluginState.activeIndex },
    );
  }

  function searchFor(words: Partial<FindReplaceUiState>) {
    visitRef.current = 'newWords';
    setFindState((prev) => ({ ...prev, ...words }));
  }

  function step(previous: boolean) {
    if (!editor || editor.isDestroyed || activePath === null) return;
    applyFindQueryToEditor();
    const isNew = visitRef.current === 'newWords';
    const isShown = visitRef.current === 'seen' || standOnShownMatch(editor, cover);
    const didSelect = previous
      ? editor.commands.selectPreviousFindMatch()
      : isShown && !isNew
        ? editor.commands.selectNextFindMatch()
        : editor.commands.selectCurrentFindMatch();
    if (didSelect) visitRef.current = showActiveFindMatch(editor, activePath, cover, 'step');
    syncSummaryFromEditor();
  }

  const stepFromKeyboard = useEffectEvent(step);
  const closeFindFromKeyboard = useEffectEvent(() =>
    closeFindForEditor(editor, setFindState, setMatchSummary, cover),
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!activePath || isSourceMode || event.defaultPrevented) return;
      const replace = matchesKeyboardShortcut(event, 'replace');
      if (replace || matchesKeyboardShortcut(event, 'find')) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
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

      if (event.key === 'Escape' && findState.open && !isNativeImeCompositionKey(event)) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        closeFindFromKeyboard();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activePath, editor, findState.open, isSourceMode]);

  useImperativeHandle(
    ref,
    () => ({
      openFind(documentPath) {
        if (documentPath !== activePath) return;
        if (isSourceMode || editor === null) {
          const source = getFullPageCmEntryForDoc(documentPath);
          source?.commands?.openFind(source.view);
          return;
        }
        if (!findState.open) openFindForEditor(editor, false, setFindState);
        focusAndSelect(findInputRef.current);
      },
    }),
    [activePath, editor, findState.open, isSourceMode],
  );

  function closeFind() {
    closeFindForEditor(editor, setFindState, setMatchSummary, cover);
  }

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

  if (!findState.open || !activePath || isSourceMode) return null;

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
          replacement={findState.replacement}
          replaceOpen={findState.replaceOpen}
          caseSensitive={findState.caseSensitive}
          wholeWord={findState.wholeWord}
          current={matchSummary.current}
          total={matchSummary.total}
          canReplace={matchSummary.replaceable}
          inComment={matchSummary.inComment}
          onQueryChange={(query) => searchFor({ query, activeIndex: 0 })}
          onReplacementChange={(replacement) => setFindState((prev) => ({ ...prev, replacement }))}
          onReplaceOpenChange={(replaceOpen) => setFindState((prev) => ({ ...prev, replaceOpen }))}
          onCaseSensitiveChange={(caseSensitive) => searchFor({ caseSensitive })}
          onWholeWordChange={(wholeWord) => searchFor({ wholeWord })}
          onNext={() => step(false)}
          onPrevious={() => step(true)}
          onReplaceCurrent={replaceCurrent}
          onReplaceAll={replaceAll}
          onClose={closeFind}
        />
      </div>
    </div>
  );
  return coverHost === null ? overlay : createPortal(overlay, coverHost);
}
