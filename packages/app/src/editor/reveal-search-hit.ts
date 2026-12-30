import {
  contextEvidenceFloor,
  contextMatchScore,
  findAllPassages,
} from '@inkeep/openknowledge-core/comments/passage-match';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { findScrollContainer } from '@/comments/scroll-to-anchor';
import { isFoundByName, splitTextByQueryMatches } from '@/components/command-palette-search';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { docPathFromHash, hashNamesDocument } from '@/lib/doc-hash';
import { getVisibleEditorForDoc, subscribeEditorRegistry } from './active-editor';
import { getEditorPageId } from './extensions/doc-context';
import { getEditorSourceMode } from './extensions/editor-mode-context';
import { findRenderedNodeText } from './find-replace/find-node-text';
import { EMPTY_FIND_STATE, findMatchParts } from './find-replace/find-types';
import { findLiteralMatchesInDoc, findLiteralMatchesInText } from './find-replace/literal-matcher';
import { caretOutsidePreview } from './find-replace/selection-after-find';
import { frontmatterFenceLines } from './frontmatter-fence-lines';
import { getFullPageCmEntryForDoc, subscribeFullPageCmViewRegistry } from './full-page-cm-views';
import { startHeadingLanding } from './heading-landing';
import { getPageListCache, subscribePageListCache } from './page-list-cache';
import { SEARCH_HIT_MARK_SELECTOR, setSearchHitMark } from './plugins/search-hit-mark';
import { runScrollNavigation } from './scroll-restore-coordination';

const { options } = EMPTY_FIND_STATE;

function wordsShownIn(snippet: string, query: string): { text: string; start: number } | undefined {
  const [phrase] = findLiteralMatchesInText(snippet, query, options);
  if (phrase) return phrase;
  const [longest] = splitTextByQueryMatches(snippet, query)
    .filter(({ match }) => match)
    .sort((a, b) => b.text.length - a.text.length);
  return longest;
}

function inlineText(node: ProseMirrorNode): string {
  if (node.type.name === 'image') return node.attrs.alt ?? '';
  return findRenderedNodeText(node)
    .map(({ target, text }) => (target === 'atom' ? text : ''))
    .join('');
}

export function isPassage(
  hit: { readonly path: string; readonly title?: string; readonly snippet?: string },
  query: string,
): boolean {
  return !isFoundByName(hit, query) && wordsShownIn(hit.snippet ?? '', query) !== undefined;
}

export function revealSearchHit(
  requestedPath: string,
  query: string,
  snippet: string,
  docId?: string,
): void {
  const hit = wordsShownIn(snippet, query);
  if (!hit) return;
  const words = hit.text;
  const context = {
    prefix: snippet.slice(0, hit.start).replace(/^…/, ''),
    suffix: snippet.slice(hit.start + words.length).replace(/…$/, ''),
  };
  const shown = contextEvidenceFloor(context, {
    syntaxInContext: true,
    cap: Number.POSITIVE_INFINITY,
  });
  function closest<T>(
    places: readonly T[],
    around: (place: T) => { text: string; start: number; end: number },
  ): T | undefined {
    let best: T | undefined;
    let score = Math.ceil(shown / 2) - 1;
    for (const place of places) {
      const { text, ...span } = around(place);
      const value = contextMatchScore(text, span, context, {
        syntaxIn: 'haystack',
        syntaxInContext: true,
      });
      if (value <= score) continue;
      best = place;
      if (value === shown) break;
      score = value;
    }
    return best;
  }
  function placeInPage(doc: ProseMirrorNode) {
    const read = (from: number, to: number) => doc.textBetween(from, to, ' ', inlineText);
    const places = findLiteralMatchesInDoc(doc, words, options, findRenderedNodeText).filter(
      ({ target }) => target !== 'prop',
    );
    return closest(places, (place) => {
      const before = read(Math.max(0, place.from - snippet.length), place.from);
      const after = read(place.from, Math.min(doc.content.size, place.to + snippet.length));
      const [first] = findMatchParts(place);
      const start = before.length + (first.target === 'atom' ? first.start : 0);
      return { text: before + after, start, end: start + place.text.length };
    });
  }
  function placeInText(text: string, bodyStart: number) {
    const places = findAllPassages(text, words, { syntaxIn: 'haystack' });
    return closest(
      places.filter(({ start }) => start >= bodyStart),
      (place) => ({ text, ...place }),
    );
  }

  const lifetime = new AbortController();
  const { signal } = lifetime;
  const stop = () => lifetime.abort();
  let landedPath: string | undefined;
  const checkRoute = (_previousRoute?: string, traversed = false) => {
    const route = currentRoute();
    if (docId && !landedPath && !traversed && docPathFromHash(route)) return;
    if (!hashNamesDocument(route, landedPath ?? requestedPath)) stop();
  };
  const unsubscribe = subscribeRoute(checkRoute);
  signal.addEventListener('abort', unsubscribe);
  getBrainScopeSignal().addEventListener('abort', stop, { signal });
  for (const event of ['keydown', 'pointerdown', 'pagehide'])
    window.addEventListener(event, stop, { signal, capture: true });

  function land() {
    checkRoute();
    if (signal.aborted) return;
    const path = docPathFromHash(currentRoute()) ?? requestedPath;
    const cm = getFullPageCmEntryForDoc(path);
    const source = cm?.view.dom.checkVisibility({ visibilityProperty: true }) ? cm : null;
    const editor = getVisibleEditorForDoc(path);
    if (!source && (!editor || getEditorSourceMode(editor))) return;
    if (docId) {
      const editorId = editor && getEditorPageId(editor);
      const listed = getPageListCache()?.pagesByDocId?.get(docId);
      if (editorId ? editorId !== docId : listed !== path) return;
    }
    landedPath = path;
    stopWaiting();
    if (source) {
      const { view, commands, host } = source;
      if (!commands || host === 'mermaidDocEditor') return stop();
      const { doc } = view.state;
      const bodyStart = host === 'sourceEditor' ? (frontmatterFenceLines(doc)?.close.to ?? 0) : 0;
      const place = placeInText(doc.toString(), bodyStart);
      if (!place) return stop();
      runScrollNavigation(path, 'find-match', () =>
        commands.markSearchHit(view, place.start, place.end, signal),
      );
    } else if (editor) {
      const { view } = editor;
      const { tr } = view.state;
      const place = placeInPage(tr.doc);
      if (!place) return stop();
      setSearchHitMark(tr.setSelection(TextSelection.create(tr.doc, place.to)), place);
      view.dispatch(tr.setMeta('addToHistory', false));
      signal.addEventListener('abort', () => {
        if (!editor.isDestroyed) view.dispatch(setSearchHitMark(view.state.tr, null));
      });
      const target = view.dom.querySelector<HTMLElement>(SEARCH_HIT_MARK_SELECTOR);
      if (!target) return stop();
      const container = findScrollContainer(view.dom);
      const { landing } = startHeadingLanding(path, target, container, view.dom, 'find-match');
      signal.addEventListener('abort', () => landing?.cancel('superseded'));
      const caret = caretOutsidePreview(view, view.state.selection);
      if (caret) view.dispatch(view.state.tr.setSelection(caret).setMeta('addToHistory', false));
    }
  }
  let frame = 0;
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(land);
  };
  const unsubscribeEditor = subscribeEditorRegistry(schedule);
  const unsubscribeSource = subscribeFullPageCmViewRegistry(schedule);
  const unsubscribePageList = subscribePageListCache(schedule);
  function stopWaiting() {
    cancelAnimationFrame(frame);
    unsubscribeEditor();
    unsubscribeSource();
    unsubscribePageList();
  }
  signal.addEventListener('abort', stopWaiting);
  schedule();
}
