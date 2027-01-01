import { type Command, Extension, getMarkRange } from '@tiptap/core';
import type { Mark, Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { EDITOR_BUBBLE_MENU_KEY } from '../bubble-menu/bubble-menu-key';
import { getEditorView } from '../utils/get-editor-view';
import { type DiagramTexts, pageDiagramTexts } from './diagram-text';
import { marksChanged } from './find-highlights';
import { paintNodeMatchHighlights } from './find-node-highlights';
import { findRenderedNodeText } from './find-node-text';
import {
  EMPTY_FIND_STATE,
  type FindCommentText,
  type FindMatch,
  type FindMatchPart,
  type FindMatchTarget,
  type FindOptions,
  type FindReplacePluginState,
  findMatchParts,
} from './find-types';
import {
  findLiteralMatchesInComments,
  findLiteralMatchesInDoc,
  isOneText,
  marksBeyondLooks,
} from './literal-matcher';
import { caretOutsidePreview } from './selection-after-find';

interface SetFindQueryMeta {
  type: 'setQuery';
  diagrams?: DiagramTexts;
  query: string;
  options?: Partial<FindOptions>;
  activeIndex?: number;
  comments?: readonly FindCommentText[];
}

interface SetFindOptionsMeta {
  type: 'setOptions';
  options: Partial<FindOptions>;
  activeIndex?: number;
}

interface SetActiveIndexMeta {
  type: 'setActiveIndex';
  activeIndex: number;
}

interface ClearFindMatchesMeta {
  type: 'clear';
}

type FindReplaceMeta =
  | SetFindQueryMeta
  | SetFindOptionsMeta
  | SetActiveIndexMeta
  | ClearFindMatchesMeta;

export const findReplacePluginKey = new PluginKey<FindReplacePluginState>('findReplace');

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    findReplace: {
      setFindQuery: (
        query: string,
        payload?: {
          options?: Partial<FindOptions>;
          activeIndex?: number;
          comments?: readonly FindCommentText[];
        },
      ) => ReturnType;
      setFindOptions: (options: Partial<FindOptions>, activeIndex?: number) => ReturnType;
      setActiveFindIndex: (activeIndex: number) => ReturnType;
      selectCurrentFindMatch: () => ReturnType;
      selectNextFindMatch: () => ReturnType;
      selectPreviousFindMatch: () => ReturnType;
      replaceCurrentFindMatch: (replacement: string) => ReturnType;
      replaceAllFindMatches: (replacement: string) => ReturnType;
      clearFindMatches: () => ReturnType;
    };
  }
}

function findMatches(
  doc: ProseMirrorNode,
  query: string,
  options: FindOptions,
  comments: readonly FindCommentText[],
  diagrams?: DiagramTexts,
): FindMatch[] {
  const occurrence = new Map<ProseMirrorNode, number>();
  return [
    ...findLiteralMatchesInDoc(doc, query, options, (node) => {
      const labels = diagrams?.get(node);
      if (!labels) return findRenderedNodeText(node);
      const index = occurrence.get(node) ?? 0;
      occurrence.set(node, index + 1);
      return labels[index] ?? [];
    }),
    ...findLiteralMatchesInComments(comments, query, options),
  ];
}

function matchSelection(doc: ProseMirrorNode, match: FindMatch): Selection | null {
  switch (match.target) {
    case 'comment':
    case 'diagram':
      return null;
    case 'mixed':
    case 'text':
      return TextSelection.create(doc, match.from, match.to);
    case 'atom':
      return NodeSelection.create(doc, match.from);
    case 'prop':
      return (
        Selection.findFrom(doc.resolve(match.from + 1), 1, true) ??
        Selection.findFrom(doc.resolve(match.from), -1, true)
      );
  }
}

function selectMatch(tr: Transaction, match: FindMatch | undefined): Transaction {
  const selection = match ? matchSelection(tr.doc, match) : null;
  return selection ? tr.setSelection(selection).setMeta(EDITOR_BUBBLE_MENU_KEY, 'hide') : tr;
}

const MATCH_CLASS: Record<Exclude<FindMatchTarget, 'diagram'>, string> = {
  text: 'ok-find-match',
  atom: 'ok-find-atom-match',
  prop: 'ok-find-prop-match',
};

function matchDecoration(
  doc: ProseMirrorNode,
  match: Exclude<FindMatchPart, { target: 'diagram' }>,
  active: boolean,
): Decoration {
  const base = MATCH_CLASS[match.target];
  const attrs = { class: active ? `${base} ${base}-active` : base };
  if (match.target !== 'text') return Decoration.node(match.from, match.to, attrs);
  const start = doc.resolve(match.from);
  return start.parent.type.name === 'rawMdxFallback'
    ? Decoration.node(start.before(), start.after(), attrs)
    : Decoration.inline(match.from, match.to, attrs);
}

function normalizeActiveIndex(activeIndex: number, total: number): number {
  if (total <= 0) return 0;
  if (!Number.isFinite(activeIndex)) return 0;
  return Math.min(Math.max(Math.trunc(activeIndex), 0), total - 1);
}

function recomputeState(
  state: EditorState,
  query: string,
  options: FindOptions,
  activeIndex: number,
  comments: readonly FindCommentText[],
  diagrams?: DiagramTexts,
): Omit<FindReplacePluginState, 'ownedSelection' | 'placedSelection'> {
  const matches = findMatches(state.doc, query, options, comments, diagrams);
  return {
    query,
    options,
    activeIndex: normalizeActiveIndex(activeIndex, matches.length),
    matches,
    comments,
    diagrams,
  };
}

function nextIndex(current: number, total: number, direction: 1 | 0 | -1): number {
  if (total <= 0) return 0;
  if (current < 0) return direction === -1 ? total - 1 : 0;
  return (normalizeActiveIndex(current, total) + direction + total) % total;
}

export function findNextActiveIndexAfterReplacement(
  matches: readonly FindMatch[],
  replacedFrom: number,
  replacementLength: number,
): number {
  if (matches.length === 0) return 0;
  const replacementEnd = replacedFrom + replacementLength;
  const nextIndex = matches.findIndex(
    (match) => match.target !== 'comment' && match.from >= replacementEnd,
  );
  return nextIndex === -1 ? 0 : nextIndex;
}

function keepPercentSignsApart(
  doc: ProseMirrorNode,
  note: Mark,
  { from, to }: { readonly from: number; readonly to: number },
  replacement: string,
): string {
  const whole = getMarkRange(doc.resolve(from), note.type, note.attrs);
  if (!whole || note.attrs.sourceForm === 'html') return replacement;
  if (replacement === '' && whole.from === from && whole.to === to) return '';
  const before = whole.from === from ? '%' : doc.textBetween(from - 1, from);
  const after = whole.to === to ? '%' : doc.textBetween(to, to + 1);
  const words = `${before}${replacement}${after}`.replace(/%(?=%)/g, '% ');
  return words.slice(before.length, words.length - after.length);
}

function replaceMatch(
  tr: Transaction,
  match: { readonly from: number; readonly to: number },
  replacement: string,
): Transaction {
  const { from, to } = match;
  const kept = marksBeyondLooks(tr.doc.nodeAt(from)?.marks ?? []);
  const note = kept.find(({ type }) => type.name === 'comment');
  const words = note ? keepPercentSignsApart(tr.doc, note, match, replacement) : replacement;
  tr.insertText(words, from, to);
  for (const mark of kept) tr.addMark(from, from + words.length, mark);
  return tr;
}

export function createReplaceAllFindMatchesTransaction(
  state: EditorState,
  pluginState: FindReplacePluginState,
  replacement: string,
): Transaction | null {
  const textMatches = pluginState.matches.filter((match) => match.target === 'text');
  if (textMatches.length === 0) return null;

  const tr = state.tr.setStoredMarks(null);
  for (const match of textMatches.reverse()) replaceMatch(tr, match, replacement);
  const { query, options, comments, diagrams } = pluginState;
  const isLeft = () => findMatches(tr.doc, query, options, comments, diagrams).length > 0;
  if (!state.selection.empty && isLeft()) {
    const { $to } = tr.selection;
    const endOfMarked = Selection.findFrom($to, -1, true) ?? Selection.findFrom($to, 1, true);
    if (endOfMarked) tr.setSelection(endOfMarked);
  }
  const meta: FindReplaceMeta = { type: 'setActiveIndex', activeIndex: 0 };
  return tr.setMeta(findReplacePluginKey, meta).scrollIntoView();
}

function selectMatchTransaction(state: EditorState, activeIndex: number): Transaction | null {
  const pluginState = findReplacePluginKey.getState(state);
  const match = pluginState?.matches[activeIndex];
  if (!match) return null;
  const tr = selectMatch(
    state.tr.setMeta(findReplacePluginKey, {
      type: 'setActiveIndex',
      activeIndex,
    } satisfies FindReplaceMeta),
    match,
  );
  return match.target === 'comment' || match.target === 'diagram' ? tr : tr.scrollIntoView();
}

export function getFindReplaceState(state: EditorState) {
  return findReplacePluginKey.getState(state) ?? EMPTY_FIND_STATE;
}

function selectMatchBy(direction: 1 | 0 | -1): Command {
  return ({ state, dispatch }) => {
    const { activeIndex, matches } = getFindReplaceState(state);
    const tr = selectMatchTransaction(state, nextIndex(activeIndex, matches.length, direction));
    if (!tr) return false;
    dispatch?.(tr);
    return true;
  };
}

export function findOwnsSelection(state: EditorState): boolean {
  return getFindReplaceState(state).ownedSelection !== null;
}

export function isSelectionPlacedByFind(state: EditorState): boolean {
  return getFindReplaceState(state).placedSelection !== null;
}

function isRemoteDocumentChange(tr: Transaction): boolean {
  const sync = tr.getMeta(ySyncPluginKey) as
    | { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean }
    | undefined;
  return sync?.isChangeOrigin === true && !sync.isUndoRedoOperation;
}

function ownedSelectionAfter(
  tr: Transaction,
  meta: FindReplaceMeta | undefined,
  owned: Selection | null,
  selection: Selection,
): Selection | null {
  if (meta && tr.selectionSet) return selection;
  if (!owned) return null;
  if (isRemoteDocumentChange(tr)) return selection;
  const mapped = tr.docChanged ? owned.map(tr.doc, tr.mapping) : owned;
  return mapped.eq(selection) ? mapped : null;
}

function isEditedAt({ mapping }: Transaction, { from, to }: Selection): boolean {
  return [from, to].some((pos) => {
    const { deletedBefore, deletedAfter } = mapping.mapResult(pos);
    return deletedBefore || deletedAfter || mapping.map(pos, -1) !== mapping.map(pos, 1);
  });
}

function placedSelectionAfter(
  tr: Transaction,
  meta: FindReplaceMeta | undefined,
  placed: Selection | null,
  selection: Selection,
): Selection | null {
  if (meta && tr.selectionSet) return selection;
  if (!placed) return null;
  if (tr.getMeta(ySyncPluginKey)?.isChangeOrigin) return selection;
  if (!meta && isEditedAt(tr, placed)) return null;
  const mapped = tr.docChanged ? placed.map(tr.doc, tr.mapping) : placed;
  return mapped.eq(selection) ? mapped : null;
}

function sameFindTarget(a: FindMatch, b: FindMatch, tr: Transaction): boolean {
  if (a.target === 'comment' || b.target === 'comment')
    return (
      a.target === 'comment' &&
      b.target === 'comment' &&
      a.messageId === b.messageId &&
      a.threadId === b.threadId &&
      a.occurrence === b.occurrence
    );
  if (
    a.target !== b.target ||
    tr.mapping.map(a.from) !== b.from ||
    tr.mapping.map(a.to, -1) !== b.to
  )
    return false;
  if (a.target === 'diagram' && b.target === 'diagram')
    return a.runs[0]?.node === b.runs[0]?.node && a.start === b.start;
  if (a.target === 'prop' && b.target === 'prop') return a.prop === b.prop && a.start === b.start;
  if (a.target === 'atom' && b.target === 'atom') return a.start === b.start;
  return true;
}

function keepFindTarget(
  previous: FindReplacePluginState,
  next: Omit<FindReplacePluginState, 'ownedSelection' | 'placedSelection'>,
  tr: Transaction,
) {
  const current = previous.matches[previous.activeIndex];
  if (current) {
    const index = next.matches.findIndex((match) => sameFindTarget(current, match, tr));
    if (index !== -1) return { ...next, activeIndex: index };
  }
  const diagram = current?.target === 'diagram' ? current : previous.pendingDiagram;
  if (!diagram) return next;
  const { caption, start, occurrence } = diagram;
  const mapped = tr.mapping.mapResult(diagram.from);
  const from = mapped.deleted ? tr.mapping.map(diagram.from, -1) : mapped.pos;
  const activeIndex = next.matches.findIndex(
    (match) =>
      match.target === 'diagram' &&
      match.from === from &&
      match.caption === caption &&
      match.occurrence === occurrence &&
      match.start === start,
  );
  return {
    ...next,
    activeIndex,
    pendingDiagram: activeIndex < 0 ? { from, caption, start, occurrence } : undefined,
  };
}

function applyFindMeta(
  previous: FindReplacePluginState,
  meta: FindReplaceMeta | undefined,
  tr: Transaction,
  newState: EditorState,
) {
  let { query, options, activeIndex, comments, diagrams } = previous;

  if (meta?.type === 'setQuery') {
    query = meta.query;
    diagrams = meta.diagrams;
    options = { ...options, ...meta.options };
    activeIndex = meta.activeIndex ?? 0;
    comments = meta.comments ?? comments;
  } else if (meta?.type === 'setOptions') {
    options = { ...options, ...meta.options };
    activeIndex = meta.activeIndex ?? activeIndex;
  } else if (meta?.type === 'setActiveIndex') {
    activeIndex = meta.activeIndex;
  } else if (!tr.docChanged) {
    return previous;
  }

  if (query.length === 0) return { query, options, activeIndex: 0, matches: [], comments };
  const next = recomputeState(newState, query, options, activeIndex, comments, diagrams);
  if (
    (!meta || meta.type === 'setQuery') &&
    query === previous.query &&
    activeIndex === previous.activeIndex &&
    (diagrams || previous.diagrams || previous.pendingDiagram)
  ) {
    return keepFindTarget(previous, next, tr);
  }
  return next;
}

export function findReplacePlugin(): Plugin {
  return new Plugin({
    key: findReplacePluginKey,
    state: {
      init: () => EMPTY_FIND_STATE,
      apply(tr, previous, _oldState, newState) {
        const meta = tr.getMeta(findReplacePluginKey) as FindReplaceMeta | undefined;
        const placedSelection = placedSelectionAfter(
          tr,
          meta,
          previous.placedSelection,
          newState.selection,
        );
        if (meta?.type === 'clear')
          return placedSelection ? { ...EMPTY_FIND_STATE, placedSelection } : EMPTY_FIND_STATE;

        const next = applyFindMeta(previous, meta, tr, newState);
        const ownedSelection = ownedSelectionAfter(
          tr,
          meta,
          previous.ownedSelection,
          newState.selection,
        );
        if (
          next === previous &&
          ownedSelection === previous.ownedSelection &&
          placedSelection === previous.placedSelection
        )
          return previous;
        return { ...next, ownedSelection, placedSelection };
      },
    },
    view(editorView) {
      let clear = () => {};
      const repaint = () => {
        clear();
        clear = paintNodeMatchHighlights(editorView, getFindReplaceState(editorView.state));
      };
      repaint();
      const nodeViewRewrites = new MutationObserver((changes) => {
        if (changes.every(marksChanged)) return;
        const { query, activeIndex } = getFindReplaceState(editorView.state);
        if (
          query &&
          changes.some((change) => {
            if (marksChanged(change)) return false;
            const { target, type } = change;
            const element = target instanceof Element ? target : target.parentElement;
            if (type === 'attributes') return !!element?.querySelector('.ok-mermaid-svg');
            if (element?.closest('[data-component-type="mermaid"]')) return true;
            return [...change.removedNodes, ...change.addedNodes].some(
              (node) =>
                node instanceof Element &&
                (node.matches('.ok-mermaid-svg') || node.querySelector('.ok-mermaid-svg')),
            );
          })
        ) {
          editorView.dispatch(
            editorView.state.tr.setMeta(findReplacePluginKey, {
              type: 'setQuery',
              query,
              activeIndex,
              diagrams: pageDiagramTexts(editorView),
            } satisfies FindReplaceMeta),
          );
        } else repaint();
      });
      nodeViewRewrites.observe(editorView.dom, {
        attributeFilter: ['open', 'hidden'],
        childList: true,
        characterData: true,
        subtree: true,
      });
      return {
        update: repaint,
        destroy() {
          nodeViewRewrites.disconnect();
          clear();
        },
      };
    },
    props: {
      decorations(state) {
        const pluginState = findReplacePluginKey.getState(state);
        if (!pluginState || pluginState.matches.length === 0) return null;

        return DecorationSet.create(
          state.doc,
          pluginState.matches.flatMap((match, index) =>
            findMatchParts(match)
              .filter((part) => part.target !== 'diagram')
              .map((part) => matchDecoration(state.doc, part, index === pluginState.activeIndex)),
          ),
        );
      },
    },
  });
}

export const TiptapFindReplace = Extension.create({
  name: 'findReplace',

  addCommands() {
    return {
      setFindQuery:
        (query, payload) =>
        ({ state, dispatch, editor }) => {
          if (!dispatch) return true;
          const view = getEditorView(editor);
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'setQuery',
              query,
              diagrams: query && view ? pageDiagramTexts(view) : undefined,
              options: payload?.options,
              activeIndex: payload?.activeIndex,
              comments: payload?.comments,
            } satisfies FindReplaceMeta),
          );
          return true;
        },

      setFindOptions:
        (options, activeIndex) =>
        ({ state, dispatch }) => {
          if (!dispatch) return true;
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'setOptions',
              options,
              activeIndex,
            } satisfies FindReplaceMeta),
          );
          return true;
        },

      setActiveFindIndex:
        (activeIndex) =>
        ({ state, dispatch }) => {
          if (!dispatch) return true;
          dispatch(
            state.tr.setMeta(findReplacePluginKey, {
              type: 'setActiveIndex',
              activeIndex,
            } satisfies FindReplaceMeta),
          );
          return true;
        },

      selectCurrentFindMatch: () => selectMatchBy(0),
      selectNextFindMatch: () => selectMatchBy(1),
      selectPreviousFindMatch: () => selectMatchBy(-1),

      replaceCurrentFindMatch:
        (replacement) =>
        ({ state, dispatch }) => {
          const pluginState = getFindReplaceState(state);
          const match = pluginState.matches[pluginState.activeIndex];
          if (!dispatch || !pluginState.matches.length) return false;
          if (match?.target !== 'text') {
            const skipped = selectMatchTransaction(
              state,
              nextIndex(pluginState.activeIndex, pluginState.matches.length, 1),
            );
            if (!skipped) return false;
            dispatch(skipped);
            return true;
          }

          const tr = replaceMatch(state.tr.setStoredMarks(null), match, replacement);
          const nextMatches = findMatches(
            tr.doc,
            pluginState.query,
            pluginState.options,
            pluginState.comments,
            pluginState.diagrams,
          );
          const activeIndex = findNextActiveIndexAfterReplacement(
            nextMatches,
            match.from,
            tr.mapping.map(match.to) - match.from,
          );
          const nextMatch = nextMatches[activeIndex];
          tr.setMeta(findReplacePluginKey, {
            type: 'setActiveIndex',
            activeIndex,
          } satisfies FindReplaceMeta);
          selectMatch(tr, nextMatch).scrollIntoView();
          dispatch(tr);
          return true;
        },

      replaceAllFindMatches:
        (replacement) =>
        ({ state, dispatch }) => {
          const pluginState = getFindReplaceState(state);
          if (!dispatch) return false;
          const tr = createReplaceAllFindMatchesTransaction(state, pluginState, replacement);
          if (!tr) return false;
          dispatch(tr);
          return true;
        },

      clearFindMatches:
        () =>
        ({ state, dispatch, editor }) => {
          if (!dispatch) return true;
          const { ownedSelection } = getFindReplaceState(state);
          const tr = state.tr.setMeta(findReplacePluginKey, {
            type: 'clear',
          } satisfies FindReplaceMeta);
          const view = getEditorView(editor);
          const caret = ownedSelection && view && caretOutsidePreview(view, ownedSelection);
          if (caret) tr.setSelection(caret);
          else if (ownedSelection && !isOneText(state.doc, ownedSelection.from, ownedSelection.to))
            tr.setSelection(TextSelection.near(tr.doc.resolve(ownedSelection.to), -1));
          dispatch(tr);
          return true;
        },
    };
  },

  addProseMirrorPlugins() {
    return [findReplacePlugin()];
  },
});
