import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import {
  combineTransactionSteps,
  Extension,
  findChildrenInRange,
  getChangedRanges,
  getMarksBetween,
  type NodeWithPos,
} from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state';
import type { Transform } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { isUserIntentOrigin } from './extensions/autonomous-fragment-edit';
import { plainTextInsertion } from './extensions/plain-text-insertion';
import { detectGfmLinkToken, endOfTypedAddress } from './gfm-link-detector';
import { isCodeTextblock, rangeHasCodeMark } from './literal-text-context';
import { dispatchAsOwnUndoStep } from './undo-isolation';

const WHITESPACE_CLASS = '\\u0000-\\u0020\\u00A0\\u1680\\u180E\\u2000-\\u2029\\u205F\\u3000';
export const WHITESPACE = new RegExp(`[${WHITESPACE_CLASS}]`);
export const WRITTEN_WITHOUT_SPACES =
  /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\p{sc=Tibetan}、-〿・ー！-／：-＠［-｀｛-･]/u;
const ENDS_A_CLAUSE = /^[!"'),.;\]}]*$/;
const TRAILING_WHITESPACE = new RegExp(`[${WHITESPACE_CLASS}]$`);

const LINK_MARK = 'link';
const GFM_AUTOLINK_STYLE: LinkStyle = 'gfm-autolink';

export const AUTOLINK_BEFORE_MOVE_META = 'autolinkBeforeMove';
export const PREVENT_AUTOLINK_META = 'preventAutolink';

export function restOfAddress(behind: string): string {
  const [rest] = behind.split(WHITESPACE, 1);
  const [lead, ...words] = rest.split(WRITTEN_WITHOUT_SPACES);
  return words.length > 0 && ENDS_A_CLAUSE.test(lead) ? '' : rest;
}

const gfmAutolinkPluginKey = new PluginKey('gfmAutolink');

interface LinkifyCandidate {
  from: number;
  to: number;
  href: string;
  text: string;
}

function labelLeftFor(
  opened: ProseMirrorNode,
  { selection: before }: EditorState,
  { doc, selection: { $from: $next } }: EditorState,
  { mapping }: Transform,
): NodeWithPos | undefined {
  if (opened !== $next.parent || opened.childCount > 0 || $next.depth < 2) return undefined;
  const $label = doc.resolve(mapping.map(before.from, -1));
  const isNextItem = $label.depth === $next.depth && $label.after(-1) === $next.before(-1);
  return before.empty && isNextItem && $label.pos === $label.end()
    ? { node: $label.parent, pos: $label.before() }
    : undefined;
}

function detectCandidates(
  oldState: EditorState,
  newState: EditorState,
  transform: Transform,
  beforeMove: boolean,
): LinkifyCandidate[] {
  const { doc } = newState;
  const results: LinkifyCandidate[] = [];
  const ranges = getChangedRanges(transform).map(({ newRange }) => newRange);
  if (beforeMove) {
    const from = oldState.selection.from;
    const added = doc.textBetween(from, newState.selection.from, undefined, ' ');
    const space = added.search(WHITESPACE);
    if (space >= 0) ranges.push({ from, to: from + space + 1 });
  }
  for (const newRange of ranges) {
    const nodesInChangedRanges = findChildrenInRange(doc, newRange, (node) => node.isTextblock);

    let textBlock: NodeWithPos | undefined;
    let textBeforeWhitespace: string | undefined;

    if (nodesInChangedRanges.length > 1) {
      textBlock = nodesInChangedRanges[0];
      textBeforeWhitespace = doc.textBetween(
        textBlock.pos,
        textBlock.pos + textBlock.node.nodeSize,
        undefined,
        ' ',
      );
    } else if (nodesInChangedRanges.length === 1) {
      const [changed] = nodesInChangedRanges;
      const left = labelLeftFor(changed.node, oldState, newState, transform);
      const endText = doc.textBetween(newRange.from, newRange.to, ' ', ' ');
      if (!left && !TRAILING_WHITESPACE.test(endText)) continue;
      textBlock = left ?? changed;
      const end = left ? left.pos + left.node.nodeSize : newRange.to;
      textBeforeWhitespace = doc.textBetween(textBlock.pos, end, undefined, ' ');
    }

    if (!textBlock || !textBeforeWhitespace) continue;
    if (isCodeTextblock(textBlock.node)) continue;

    const words = textBeforeWhitespace.split(WHITESPACE).filter(Boolean);
    const lastWord = words[words.length - 1];
    if (!lastWord) continue;

    const detected = detectGfmLinkToken(lastWord.slice(0, endOfTypedAddress(lastWord)));
    if (!detected) continue;

    const from = textBlock.pos + textBeforeWhitespace.lastIndexOf(lastWord) + 1;
    const to = from + detected.text.length;
    if (beforeMove && to > oldState.selection.from) continue;
    results.push({ from, to, href: detected.href, text: detected.text });
  }

  return results;
}

function gfmAutolinkPlugin(): Plugin {
  let boundView: EditorView | null = null;
  let scheduled = false;
  const pending: LinkifyCandidate[] = [];

  const flush = (): void => {
    scheduled = false;
    const view = boundView;
    const candidates = pending.splice(0, pending.length);
    if (!view || view.isDestroyed) return;
    if (view.composing) return;
    if (!view.hasFocus()) return;

    const markType = view.state.schema.marks[LINK_MARK];
    if (!markType) return;

    let tr = view.state.tr;
    let changed = false;
    const docSize = view.state.doc.content.size;

    for (const candidate of candidates) {
      const { from, to, href, text } = candidate;
      if (from < 0 || to > docSize || from >= to) continue;
      if (view.state.doc.textBetween(from, to) !== text) continue;
      const isLinked = getMarksBetween(from, to, view.state.doc).some(
        ({ mark, to: linkEnd }) =>
          mark.type === markType &&
          (mark.attrs.linkStyle !== GFM_AUTOLINK_STYLE ||
            linkEnd >= to ||
            restOfAddress(text.slice(linkEnd - from)) === ''),
      );
      if (isLinked) continue;
      if (rangeHasCodeMark(view.state, from, to)) continue;

      tr = tr.addMark(from, to, markType.create({ href, linkStyle: GFM_AUTOLINK_STYLE }));
      changed = true;
    }

    if (!changed) return;
    tr = tr.setMeta(PREVENT_AUTOLINK_META, true);

    try {
      dispatchAsOwnUndoStep(view, tr);
    } catch (err) {
      console.warn(
        '[gfm-autolink] linkify dispatch failed',
        { candidates: candidates.map((c) => ({ from: c.from, to: c.to, href: c.href })) },
        err,
      );
    }
  };

  return new Plugin({
    key: gfmAutolinkPluginKey,
    view(editorView) {
      boundView = editorView;
      return {
        destroy() {
          boundView = null;
          pending.length = 0;
          scheduled = false;
        },
      };
    },
    appendTransaction(transactions, oldState, newState) {
      const single = transactions.length === 1 ? transactions[0] : null;
      const insertion = single && plainTextInsertion(single);
      if (insertion && !TRAILING_WHITESPACE.test(insertion.slice.content.child(0).textContent))
        return null;
      if (!transactions.every(isUserIntentOrigin)) return null;
      if (transactions.some((tr) => tr.getMeta(PREVENT_AUTOLINK_META))) return null;

      const docChanged = transactions.some((tr) => tr.docChanged) && !oldState.doc.eq(newState.doc);
      const beforeMove = single?.getMeta(AUTOLINK_BEFORE_MOVE_META) === true;
      if (!docChanged && !beforeMove) return null;

      if (!boundView?.hasFocus()) return null;

      const transform = single ?? combineTransactionSteps(oldState.doc, [...transactions]);
      const candidates = detectCandidates(oldState, newState, transform, beforeMove);
      if (candidates.length === 0) return null;

      pending.push(...candidates);
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
      return null;
    },
  });
}

export const GfmAutolink = Extension.create({
  name: 'gfmAutolink',

  addProseMirrorPlugins() {
    return [gfmAutolinkPlugin()];
  },
});
