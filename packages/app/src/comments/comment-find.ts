import {
  type CommentMessage,
  type CommentThread,
  commentThreadStatusOf,
} from '@inkeep/openknowledge-core/comments-api';
import { type RefObject, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  EMPTY_FIND_STATE,
  type FindCommentMatch,
  type FindCommentText,
  type FindMatch,
  type FindOptions,
  type FindReplacePluginState,
} from '@/editor/find-replace/find-types';
import { findLiteralMatchesInText } from '@/editor/find-replace/literal-matcher';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { compareTimes } from '@/lib/time';
import { draftFromCommentMessage } from './comment-mention-draft';
import { commentTextContent, contentFromCommentDraft } from './comment-rich-text';

const MATCH_HIGHLIGHT = 'ok-find-comment-match';
const ACTIVE_HIGHLIGHT = 'ok-find-comment-match-active';
const TEXT_BLOCKS = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6';
const READER_INPUTS = ['pointerdown', 'keydown', 'wheel'] as const;

let plainTextByMessage = new WeakMap<CommentMessage, string>();
let findTextsByThreads = new WeakMap<readonly CommentThread[], readonly FindCommentText[]>();

function commentMessagePlainText(message: CommentMessage): string {
  const known = plainTextByMessage.get(message);
  if (known !== undefined) return known;
  const text = commentTextContent(contentFromCommentDraft(draftFromCommentMessage(message)));
  plainTextByMessage.set(message, text);
  return text;
}

function newestThreadsFirst(threads: readonly CommentThread[]): CommentThread[] {
  return [...threads].sort(
    (a, b) => compareTimes(b.createdAt, a.createdAt) || a.id.localeCompare(b.id),
  );
}

export function commentFindTexts(threads: readonly CommentThread[]): readonly FindCommentText[] {
  const known = findTextsByThreads.get(threads);
  if (known !== undefined) return known;
  const texts = newestThreadsFirst(
    threads.filter((thread) => commentThreadStatusOf(thread) === 'open'),
  ).flatMap((thread) =>
    thread.messages.map((message) => ({
      threadId: thread.id,
      messageId: message.id,
      text: commentMessagePlainText(message),
    })),
  );
  findTextsByThreads.set(threads, texts);
  return texts;
}

let shownFind: FindReplacePluginState = EMPTY_FIND_STATE;
let scrollRequests = 0;
let revealedMatchKey: string | null = null;
const findListeners = new Set<() => void>();

function notifyFindListeners(): void {
  for (const listener of findListeners) listener();
}

export function showCommentFindMatches(state: FindReplacePluginState): void {
  if (state === shownFind) return;
  shownFind = state;
  notifyFindListeners();
}

export function wasCommentFindMatchRevealed(): boolean {
  const key = activeCommentMatchKey(shownFind, scrollRequests);
  return key !== null && key === revealedMatchKey;
}

export function requestCommentFindScroll(): void {
  scrollRequests += 1;
  notifyFindListeners();
}

registerBrainScopeReset(() => {
  plainTextByMessage = new WeakMap();
  findTextsByThreads = new WeakMap();
  scrollRequests = 0;
  revealedMatchKey = null;
  showCommentFindMatches(EMPTY_FIND_STATE);
});

function subscribeShownFind(listener: () => void): () => void {
  findListeners.add(listener);
  return () => findListeners.delete(listener);
}

function getShownFind(): FindReplacePluginState {
  return shownFind;
}

function getScrollRequests(): number {
  return scrollRequests;
}

function isCommentMatch(match: FindMatch): match is FindCommentMatch {
  return match.target === 'comment';
}

function textRanges(body: HTMLElement, query: string, options: FindOptions): StaticRange[] {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = '';
  let block: Element | null = null;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof HTMLBRElement) {
      text += '\n';
      continue;
    }
    if (!(node instanceof Text)) continue;
    const nodeBlock = node.parentElement?.closest(TEXT_BLOCKS) ?? null;
    if (nodes.length > 0 && nodeBlock !== block) text += '\n';
    block = nodeBlock;
    nodes.push(node);
    starts.push(text.length);
    text += node.data;
  }
  return findLiteralMatchesInText(text, query, options).map(({ start, end }) => {
    const first = starts.findLastIndex((nodeStart) => nodeStart <= start);
    const last = starts.findLastIndex((nodeStart) => nodeStart < end);
    return new StaticRange({
      startContainer: nodes[first],
      startOffset: start - starts[first],
      endContainer: nodes[last],
      endOffset: end - starts[last],
    });
  });
}

function paintCommentFindHighlights(
  root: HTMLElement,
  state: FindReplacePluginState,
): { readonly active: StaticRange | null; readonly clear: () => void } {
  const rangesByMessage = new Map<string, StaticRange[]>();
  const resting: StaticRange[] = [];
  let active: StaticRange | null = null;
  for (const [index, match] of state.matches.entries()) {
    if (!isCommentMatch(match)) continue;
    let ranges = rangesByMessage.get(match.messageId);
    if (ranges === undefined) {
      const body = root.querySelector<HTMLElement>(
        `[data-comment-message-id="${CSS.escape(match.messageId)}"]`,
      );
      ranges = body === null ? [] : textRanges(body, state.query, state.options);
      rangesByMessage.set(match.messageId, ranges);
    }
    const range = ranges[match.occurrence];
    if (range === undefined) continue;
    if (index === state.activeIndex) active = range;
    else resting.push(range);
  }

  const restingHighlight = new Highlight(...resting);
  const activeHighlight = new Highlight(...(active === null ? [] : [active]));
  activeHighlight.priority = 1;
  CSS.highlights.set(MATCH_HIGHLIGHT, restingHighlight);
  CSS.highlights.set(ACTIVE_HIGHLIGHT, activeHighlight);
  return {
    active,
    clear() {
      if (CSS.highlights.get(MATCH_HIGHLIGHT) === restingHighlight) {
        CSS.highlights.delete(MATCH_HIGHLIGHT);
      }
      if (CSS.highlights.get(ACTIVE_HIGHLIGHT) === activeHighlight) {
        CSS.highlights.delete(ACTIVE_HIGHLIGHT);
      }
    },
  };
}

function activeCommentMatchKey(
  { matches, activeIndex, query, options }: FindReplacePluginState,
  scrollRequest: number,
) {
  const active = matches[activeIndex];
  if (active === undefined || !isCommentMatch(active)) return null;
  return JSON.stringify([query, options, active.messageId, active.occurrence, scrollRequest]);
}

function scrolls(element: HTMLElement): boolean {
  const { overflowX, overflowY } = getComputedStyle(element);
  return [overflowX, overflowY].some((overflow) => overflow === 'auto' || overflow === 'scroll');
}

function centerClippedRange(scroller: HTMLElement, range: Range): void {
  const rect = range.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  const left = box.left + scroller.clientLeft;
  const right = left + scroller.clientWidth;
  const top = box.top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  if (rect.left < left || rect.right > right) {
    scroller.scrollLeft += (rect.left + rect.right - left - right) / 2;
  }
  if (rect.top < top || rect.bottom > bottom) {
    scroller.scrollTop += (rect.top + rect.bottom - top - bottom) / 2;
  }
}

function revealMatch(panelBody: HTMLElement, match: StaticRange): void {
  const range = new Range();
  range.setStart(match.startContainer, match.startOffset);
  range.setEnd(match.endContainer, match.endOffset);
  for (
    let element = match.startContainer.parentElement;
    element !== null && element !== panelBody;
    element = element.parentElement
  ) {
    if (scrolls(element)) centerClippedRange(element, range);
  }
  const rect = range.getBoundingClientRect();
  const box = panelBody.getBoundingClientRect();
  panelBody.scrollTop += (rect.top + rect.bottom - box.top - box.bottom) / 2;
}

export function useCommentFindHighlights(
  rootRef: RefObject<HTMLElement | null>,
  onScreen: boolean,
): () => void {
  const state = useSyncExternalStore(subscribeShownFind, getShownFind, getShownFind);
  const scrollRequest = useSyncExternalStore(
    subscribeShownFind,
    getScrollRequests,
    getScrollRequests,
  );
  const revealedKey = useRef<string | null>(null);
  const heldInView = useRef(false);
  useEffect(() => {
    const activeKey = activeCommentMatchKey(state, scrollRequest);
    if (activeKey === null) revealedKey.current = null;
    const root = rootRef.current;
    if (root === null || typeof CSS === 'undefined' || !('highlights' in CSS)) return;
    if (!state.matches.some(isCommentMatch)) return;
    let active: StaticRange | null = null;
    let clear = () => {};
    const reveal = () => {
      if (!onScreen || active === null || activeKey === null) return;
      if (revealedKey.current === activeKey && !heldInView.current) return;
      active.startContainer.parentElement?.scrollIntoView({
        block: 'center',
        inline: 'nearest',
        behavior: 'auto',
      });
      revealMatch(root, active);
      revealedKey.current = activeKey;
      revealedMatchKey = activeKey;
      heldInView.current = true;
    };
    const resizes = new ResizeObserver(reveal);
    const paint = () => {
      clear();
      ({ active, clear } = paintCommentFindHighlights(root, state));
      for (const element of [root, ...root.children]) resizes.observe(element);
      reveal();
    };
    const release = () => {
      heldInView.current = false;
    };
    paint();
    if (onScreen) revealedMatchKey = revealedKey.current;
    const mutations = new MutationObserver(paint);
    mutations.observe(root, { childList: true, characterData: true, subtree: true });
    for (const input of READER_INPUTS) {
      window.addEventListener(input, release, { capture: true, passive: true });
    }
    return () => {
      mutations.disconnect();
      resizes.disconnect();
      for (const input of READER_INPUTS) {
        window.removeEventListener(input, release, { capture: true });
      }
      revealedMatchKey = null;
      clear();
    };
  }, [rootRef, state, scrollRequest, onScreen]);
  return () => {
    heldInView.current = false;
  };
}

export interface CommentSearchHit {
  readonly thread: CommentThread;
  readonly message: CommentMessage;
  readonly text: string;
  readonly matchStart: number;
}

export function searchCommentThreads(
  threads: readonly CommentThread[],
  query: string,
  limit: number,
): CommentSearchHit[] {
  const hits: CommentSearchHit[] = [];
  for (const thread of newestThreadsFirst(threads)) {
    if (hits.length >= limit) break;
    for (const message of thread.messages) {
      const text = commentMessagePlainText(message);
      const [match] = findLiteralMatchesInText(text, query, {
        caseSensitive: false,
        wholeWord: false,
      });
      if (query === '' || match !== undefined) {
        hits.push({ thread, message, text, matchStart: match?.start ?? 0 });
        break;
      }
    }
  }
  return hits;
}
