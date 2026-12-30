import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { type Editor, Extension, getMarkRange, getMarksBetween, type Range } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Mark, type Node as PmNode } from '@tiptap/pm/model';
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { RemoveMarkStep, ReplaceStep } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { type AnchoredRange, anchorRange, moveAnchoredRange } from '@/comments/anchored-range';
import { WHITESPACE } from '../gfm-autolink-plugin';
import { detectGfmLinkToken } from '../gfm-link-detector';
import { isOwnUndoRedo, isUserIntentOrigin } from './autonomous-fragment-edit';

interface OpenEnd {
  readonly side: 'nodeBefore' | 'nodeAfter';
  readonly goesOnWith: 'words' | 'letters';
}

interface LinkRun extends Readonly<Range> {
  readonly link: Mark;
  readonly words: string;
}

interface SplitAddress extends LinkRun {
  readonly head: string;
}

type FollowedSplit = SplitAddress & AnchoredRange;

const BARE_ADDRESS: LinkStyle = 'gfm-autolink';
const CUT_OFF_A_BARE_ADDRESS = /[*_~]$/;
const LETTERS = /^[\p{L}\p{M}\p{N}'’]+$/u;
const LEADING_OUT = /^(?:Arrow|End$)/;
const SIDES = ['nodeBefore', 'nodeAfter'] as const;

const splitAddresses = new PluginKey<readonly FollowedSplit[]>('splitAddresses');
const openEndKey = new PluginKey<OpenEnd | null>('linkEnd');

function markIn(marks: readonly Mark[] | null | undefined, name: string): Mark | undefined {
  return marks?.find(({ type }) => type.name === name);
}

function codeOfLinkBeside(doc: PmNode, pos: number): Mark | undefined {
  const { nodeBefore, nodeAfter } = doc.resolve(pos);
  const beside = (nodeBefore ?? nodeAfter)?.marks;
  const beyond = nodeBefore ? nodeAfter?.marks : null;
  return markIn(beside, 'link') && !markIn(beyond, 'code') ? markIn(beside, 'code') : undefined;
}

function withoutThreads({ marks }: PmNode): Mark[] {
  return marks.filter(({ type }) => type.name !== COMMENT_THREAD_MARK_NAME);
}

function linksTouching(doc: PmNode, { from, to }: Range): LinkRun[] {
  const { parent, parentOffset } = doc.resolve(from);
  const word = parent.textBetween(0, parentOffset, ' ', ' ').split(WHITESPACE).at(-1) ?? '';
  const runs = new Map<number, LinkRun>();
  const addRun = ({ marks }: PmNode, pos: number) => {
    const link = markIn(marks, 'link');
    const run = link && getMarkRange(doc.resolve(pos), link.type, link.attrs);
    if (!run) return;
    runs.set(run.from, { link, ...run, words: doc.textBetween(run.from, run.to, ' ', ' ') });
  };
  const read = (start: number, end: number) =>
    doc.nodesBetween(start, Math.min(doc.content.size, end + 1), addRun);
  read(from - word.length, from);
  read(to, to);
  return [...runs.values()];
}

function linkOfWords(doc: PmNode, { from, to }: Range): Mark | undefined {
  const run = linksTouching(doc, { from, to }).find((link) => link.from <= from && from < link.to);
  const beyond = run && run.to < to ? doc.textBetween(run.to, to) : '';
  return beyond.trim() === '' ? run?.link : undefined;
}

function isAddress({ link, words }: LinkRun): boolean {
  const { href, linkStyle } = link.attrs;
  if (linkStyle === BARE_ADDRESS) return true;
  const address = detectGfmLinkToken(words);
  if (!address) return linkStyle === 'autolink';
  const hasNothingElse = link.eq(link.type.create({ href, linkStyle }));
  return hasNothingElse && address.text === words && address.href === href;
}

function addressAt(doc: PmNode, start: number): LinkRun | undefined {
  const pos = doc.resolve(start);
  if (markIn(pos.nodeAfter?.marks, 'link')) {
    const run = linksTouching(doc, { from: start, to: start }).find(
      (candidate) => candidate.from <= start && start < candidate.to,
    );
    if (run && isAddress(run) && detectGfmLinkToken(run.words)?.href === run.link.attrs.href)
      return run;
    return;
  }
  if (!pos.textOffset || pos.parent.type.spec.code || markIn(pos.marks(), 'code')) return;
  const head = pos.nodeBefore?.text?.split(WHITESPACE).at(-1);
  const tail = pos.nodeAfter?.text?.split(WHITESPACE, 1)[0];
  if (!head || !tail || !detectGfmLinkToken(head)) return;
  const token = detectGfmLinkToken(head + tail);
  if (!token || token.text.length <= head.length) return;
  const from = start - head.length;
  return {
    from,
    to: from + token.text.length,
    words: token.text,
    link: doc.type.schema.marks.link.create({ href: token.href, linkStyle: BARE_ADDRESS }),
  };
}

function breakText(node: PmNode): string {
  return node.type.name === 'hardBreak' ? ' ' : '\ufffc';
}

function splitAddress(tr: Transaction): SplitAddress | undefined {
  const growth = tr.doc.content.size - tr.before.content.size;
  const [step] = tr.steps;
  if (growth <= 0) return;
  if (
    step instanceof ReplaceStep &&
    step.slice.content.firstChild?.isText &&
    !WHITESPACE.test(step.slice.content.firstChild.textContent)
  )
    return;
  const isInText = step instanceof ReplaceStep && tr.before.resolve(step.from).parent.inlineContent;
  const start = isInText ? step.from : tr.before.content.findDiffStart(tr.doc.content);
  if (start === null) return;
  const run = addressAt(tr.before, start);
  if (!run) return;
  const to = run.to + growth;
  const text = tr.doc.textBetween(run.from, to, ' ', breakText);
  const parts = text.split(WHITESPACE);
  if (parts.length < 2 || !parts[0] || !parts.at(-1) || parts.join('') !== run.words) return;
  return { ...run, to, head: parts[0] };
}

function standsAt(doc: PmNode, from: number, words: string): boolean {
  return doc.textBetween(from, Math.min(from + words.length, doc.content.size)) === words;
}

function trackSplits(
  tr: Transaction,
  splits: readonly FollowedSplit[],
  before: EditorState,
): readonly FollowedSplit[] {
  if (!tr.docChanged) return splits;
  const split: SplitAddress | undefined = tr.getMeta(splitAddresses);
  const next: FollowedSplit[] = split
    ? [{ ...split, ...anchorRange(before, split.from, split.from + split.head.length) }]
    : [];
  for (const run of splits) {
    const head = moveAnchoredRange(run, tr, before);
    if (head && !standsAt(tr.doc, head.from, run.words)) next.push({ ...run, ...head });
  }
  return next;
}

function rejoinAddresses(tr: Transaction, splits: readonly FollowedSplit[]): void {
  for (const run of splits) {
    const from = tr.mapping.map(run.from);
    const to = from + run.words.length;
    if (!standsAt(tr.doc, from, run.words)) continue;
    const prefix = detectGfmLinkToken(run.head);
    const end = from + (prefix?.text.length ?? 0);
    if (prefix) {
      const current = linksTouching(tr.doc, { from, to: end }).find(
        (link) => link.from === from && link.to === end,
      );
      if (!current) continue;
      const { link } = current;
      if (!link.eq(link.type.create({ href: prefix.href, linkStyle: link.attrs.linkStyle })))
        continue;
    }
    const hasOwnLink = getMarksBetween(end, to, tr.doc).some(
      ({ mark, ...range }) =>
        mark.type === run.link.type &&
        !isAddress({ link: mark, ...range, words: tr.doc.textBetween(range.from, range.to) }),
    );
    if (!hasOwnLink) tr.addMark(from, to, run.link);
  }
}

function bareStyle(href: string): LinkStyle {
  return CUT_OFF_A_BARE_ADDRESS.test(href) ? 'inline' : BARE_ADDRESS;
}

function textBehind(doc: PmNode, pos: number, formats: readonly Mark[]): string {
  const $pos = doc.resolve(pos);
  let text = '';
  for (const node of $pos.parent.children.slice($pos.index())) {
    if (!node.isText || !Mark.sameSet(withoutThreads(node), formats)) break;
    text += node.text;
  }
  return text;
}

function extendAddresses(tr: Transaction): void {
  for (const [index, step] of [...tr.steps].entries()) {
    if (!(step instanceof ReplaceStep) || step.slice.size > 0) continue;
    if (!WHITESPACE.test(tr.docs[index].textBetween(step.from, step.to, ' ', breakText))) continue;
    const end = tr.mapping.slice(index + 1).map(step.from, -1);
    const run = linksTouching(tr.doc, { from: end, to: end }).find(({ to }) => to === end);
    const { nodeBefore } = tr.doc.resolve(end);
    if (!run || !nodeBefore || !isAddress(run)) continue;
    const { href, linkStyle } = run.link.attrs;
    if (linkStyle !== BARE_ADDRESS && linkStyle !== bareStyle(href)) continue;
    const formats = run.link.removeFromSet(withoutThreads(nodeBefore));
    if (markIn(formats, 'code')) continue;
    const [behind] = textBehind(tr.doc, end, formats).split(WHITESPACE, 1);
    const address = detectGfmLinkToken(run.words + behind);
    const added = address?.text.slice(run.words.length);
    if (!address || !added || address.href !== href + added) continue;
    const attrs = { href: address.href, linkStyle: bareStyle(address.href) };
    tr.addMark(run.from, run.from + address.text.length, run.link.type.create(attrs));
  }
}

function followAddresses(
  tr: Transaction,
  { from, to }: Range,
  typed: string,
  addresses: readonly LinkRun[],
): void {
  for (const run of linksTouching(tr.doc, { from, to })) {
    const { link } = run;
    if (!addresses.some((address) => address.link.eq(link))) continue;
    const upTo = (end: number) => tr.doc.textBetween(run.from, end, ' ', ' ');
    const typedOn = from < run.to ? 0 : typed.split(WHITESPACE, 1)[0].length;
    const before = detectGfmLinkToken(upTo(from));
    const grows = typedOn > 0 && (before?.text.length ?? 0) <= run.words.length;
    const words = upTo(grows ? from + typedOn : run.to);
    if (addresses.some((address) => address.words === words)) continue;
    const address = detectGfmLinkToken(words.split(WHITESPACE, 1)[0]);
    const href: string = address?.href ?? link.attrs.href;
    let linkStyle: LinkStyle = link.attrs.linkStyle;
    if (!address && linkStyle === 'inline') linkStyle = 'autolink';
    else if (linkStyle !== 'autolink') linkStyle = bareStyle(href);
    tr.removeMark(run.from, run.to, link);
    tr.addMark(
      run.from,
      run.from + (address?.text ?? (before ? words : run.words)).length,
      link.type.create({ ...link.attrs, href, linkStyle }),
    );
  }
}

function linkBeside({ selection }: Pick<Transaction, 'selection'>, side: OpenEnd['side']) {
  return selection.empty ? markIn(selection.$from[side]?.marks, 'link') : undefined;
}

function settleLinks({ state }: Editor, tr: Transaction, isTyped: boolean): void {
  const open = openEndKey.getState(state);
  const openLink = open ? linkBeside(state, open.side) : undefined;
  for (const [index, step] of [...tr.steps].entries()) {
    if (!(step instanceof ReplaceStep || step instanceof RemoveMarkStep)) continue;
    const doc = tr.docs[index];
    const from = tr.mapping.slice(index + 1).map(step.from, -1);
    const to = tr.mapping.slice(index).map(step.to);
    const addresses = linksTouching(doc, step).filter(
      (run) => isAddress(run) && !(run.link.attrs.linkStyle === 'inline' && openLink?.eq(run.link)),
    );
    const written = step instanceof ReplaceStep ? step.slice.content : null;
    const text =
      written?.childCount === 1 && written.firstChild?.isText ? written.firstChild : null;
    const typed = text?.text ?? '';
    const isLinked = markIn(text?.marks, 'link') !== undefined;
    const isReplacing = step.from < step.to;
    const isWord = tr.getMeta('composition') !== undefined || LETTERS.test(typed);
    const goesOn = isTyped && (isWord || open?.goesOnWith === 'words');
    const opened = isReplacing ? linkOfWords(doc, step) : markIn(state.storedMarks, 'link');
    const link = opened ?? (goesOn ? openLink : undefined);
    if (text && !isLinked) {
      const isInserted = !state.storedMarks && !tr.getMeta('paste');
      const code = isInserted && codeOfLinkBeside(doc, step.from);
      if (link) tr.addMark(from, to, link);
      else if (code) tr.removeMark(from, to, code);
    }
    const typedOn = isLinked || markIn(text?.marks, 'code') ? '' : typed;
    followAddresses(tr, { from, to }, typedOn, addresses);
    const isHere = to === tr.selection.from && (written?.size === 0 || !isReplacing);
    if (!isTyped && !isHere) continue;
    const side = link && SIDES.find((at) => linkBeside(tr, at)?.attrs.href === link.attrs.href);
    const goesOnWith = open?.goesOnWith ?? (text ? 'words' : 'letters');
    tr.setMeta(openEndKey, side ? { side, goesOnWith } : null);
  }
}

function closeEnd({ state, dispatch }: EditorView): void {
  if (openEndKey.getState(state)) dispatch(state.tr.setMeta(openEndKey, null));
}

export const LinkEnd = Extension.create<object, { isTyping: boolean }>({
  name: 'linkEnd',

  addStorage: () => ({ isTyping: false }),

  dispatchTransaction({ transaction, next }) {
    const split = splitAddress(transaction);
    if (split) transaction.setMeta(splitAddresses, split);
    if (
      transaction.docChanged &&
      isUserIntentOrigin(transaction) &&
      !isHistoryTransaction(transaction)
    ) {
      if (split) {
        const kept = detectGfmLinkToken(split.head)?.text.length ?? 0;
        transaction.removeMark(split.from + kept, split.to, split.link);
      }
      settleLinks(this.editor, transaction, this.storage.isTyping);
      rejoinAddresses(transaction, splitAddresses.getState(this.editor.state) ?? []);
      if (!transaction.doc.type.schema.marks.commentFile) extendAddresses(transaction);
    }
    next(transaction);
  },

  addProseMirrorPlugins() {
    const { storage } = this;
    return [
      new Plugin<readonly FollowedSplit[]>({
        key: splitAddresses,
        state: { init: () => [], apply: trackSplits },
      }),
      new Plugin<OpenEnd | null>({
        key: openEndKey,
        state: {
          init: () => null,
          apply(tr, open, before, after) {
            const settled: OpenEnd | null | undefined = tr.getMeta(openEndKey);
            if (settled !== undefined || !open) return settled ?? null;
            const isMoved = !tr.docChanged && !tr.selection.eq(before.selection);
            if (isMoved || isOwnUndoRedo(tr) || isHistoryTransaction(tr)) return null;
            const [was, is] = [before, after].map(
              ({ selection }) => selection.$from.nodeBefore?.text ?? '',
            );
            return linkBeside(after, open.side) && is.endsWith(was) ? open : null;
          },
        },
        props: {
          handleTextInput() {
            storage.isTyping = true;
            queueMicrotask(() => {
              storage.isTyping = false;
            });
            return false;
          },
          handleClick(view) {
            closeEnd(view);
            return false;
          },
          handleDOMEvents: {
            keydown(view, { key }) {
              if (LEADING_OUT.test(key)) closeEnd(view);
              return false;
            },
            compositionstart(view) {
              const { doc, storedMarks, tr } = view.state;
              const caret = view.dom.ownerDocument.getSelection();
              if (storedMarks || !caret?.isCollapsed || !caret.focusNode) return false;
              const $caret = doc.resolve(view.posAtDOM(caret.focusNode, caret.focusOffset));
              // UPSTREAM(prosemirror-view@1.44.3): text composed with no text before it goes inside the marks behind the caret and takes a non-inclusive one off its words
              if (!$caret.nodeBefore?.isText && markIn($caret.nodeAfter?.marks, 'link')) {
                const code = codeOfLinkBeside(doc, $caret.pos);
                const marks = $caret.marks().filter((mark) => mark !== code);
                view.dispatch(tr.setSelection(new TextSelection($caret)).setStoredMarks(marks));
              }
              return false;
            },
          },
        },
      }),
    ];
  },
});
