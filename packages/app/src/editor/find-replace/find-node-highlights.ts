import type { EditorView } from '@tiptap/pm/view';
import { diagramRange } from './diagram-text';
import { paintRanges } from './find-highlights';
import { type FindRenderedMatch, type FindReplacePluginState, findMatchParts } from './find-types';

const MATCH_HIGHLIGHT = 'ok-find-node-match';
const ACTIVE_HIGHLIGHT = 'ok-find-node-match-active';

function renderedTextNode(view: EditorView, match: FindRenderedMatch): Text | null {
  const dom = view.nodeDOM(match.from);
  if (!(dom instanceof HTMLElement)) return null;
  const host =
    match.target === 'prop' ? dom.querySelector(`[data-find-prop="${match.prop}"]`) : dom;
  if (host === null) return null;
  const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT).nextNode();
  return text instanceof Text && text.data.slice(match.start, match.end) === match.text
    ? text
    : null;
}

function matchRange(view: EditorView, match: FindRenderedMatch): StaticRange | null {
  if (match.target === 'diagram') return diagramRange(match.runs, match.start, match.end);
  const text = renderedTextNode(view, match);
  if (text === null) return null;
  return new StaticRange({
    startContainer: text,
    startOffset: match.start,
    endContainer: text,
    endOffset: match.end,
  });
}

function noop(): void {}

export function paintNodeMatchHighlights(
  view: EditorView,
  state: FindReplacePluginState,
): () => void {
  const resting: StaticRange[] = [];
  const active: StaticRange[] = [];
  state.matches.forEach((match, index) => {
    for (const part of findMatchParts(match)) {
      if (part.target === 'text') continue;
      const range = matchRange(view, part);
      if (range) (index === state.activeIndex ? active : resting).push(range);
    }
  });
  if (resting.length === 0 && active.length === 0) return noop;

  const clearResting = paintRanges(MATCH_HIGHLIGHT, resting, false);
  const clearActive = paintRanges(ACTIVE_HIGHLIGHT, active, true);
  return () => {
    clearResting();
    clearActive();
  };
}
