import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { type Editor, Extension, getMarkRange, getMarksBetween, type Range } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { type Fragment, Mark, type Node as PmNode } from '@tiptap/pm/model';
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
import { labelSpellsHref } from '../clipboard/lone-url';
import { SPELLING_MARKS } from '../clipboard/pasted-cells';
import { restOfAddress, WHITESPACE, WRITTEN_WITHOUT_SPACES } from '../gfm-autolink-plugin';
import { detectGfmLinkToken, endOfTypedAddress } from '../gfm-link-detector';
import { isOwnUndoRedo, isUserIntentOrigin } from './autonomous-fragment-edit';

interface OpenEnd {
  readonly side: 'nodeBefore' | 'nodeAfter';
  readonly goesOnWith: 'words' | 'letters';
  readonly replacesAddress: boolean;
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
const NOT_IN_AN_EMAIL_ADDRESS = /[^\p{L}\w.+@-]/u;
const NOT_IN_THE_HEAD_OF_A_WEB_ADDRESS = /(?<!https?:?\/?)[^\p{L}\w.-]/iu;
const LETTERS = /^[\p{L}\p{M}\p{N}'’]+$/u;
const ENDS_IN_A_SIGN = /[^\p{L}\p{M}\p{N}]$/u;
export const LEADING_OUT = /^(?:Arrow|End$)/;
const SIDES = ['nodeBefore', 'nodeAfter'] as const;

const splitAddresses = new PluginKey<readonly FollowedSplit[]>('splitAddresses');
const openEndKey = new PluginKey<OpenEnd | null>('linkEnd');

function markIn(marks: readonly Mark[] | null | undefined, name: string): Mark | undefined {
  return marks?.find(({ type }) => type.name === name);
}

function isNameInPieces(written: Fragment): boolean {
  const { content, size } = written;
  const isPlain = content.every(({ isText, marks }) => isText && !markIn(marks, 'link'));
  return content.length > 1 && isPlain && !addressOf(written.textBetween(0, size));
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

function linkOfWords(doc: PmNode, { from, to }: Range): LinkRun | undefined {
  const run = linksTouching(doc, { from, to }).find((link) => link.from <= from && from < link.to);
  const beyond = run && run.to < to ? doc.textBetween(run.to, to) : '';
  return beyond.trim() === '' ? run : undefined;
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

export function styleOfLink(words: string, href: string): LinkStyle {
  return addressOf(words) === href ? bareStyle(href) : 'inline';
}

function addressOf(words: string): string | undefined {
  const address = detectGfmLinkToken(words);
  return address?.text === words ? address.href : undefined;
}

function linkAsItsAddress(tr: Transaction, { from, to }: Range, link: Mark): boolean {
  const href = addressOf(tr.doc.textBetween(from, to, ' ', ' '));
  if (!href) return false;
  const linkStyle = link.attrs.linkStyle === 'autolink' ? 'autolink' : bareStyle(href);
  tr.addMark(from, to, link.type.create({ ...link.attrs, href, linkStyle }));
  return true;
}

function startOfWord(doc: PmNode, pos: number, link: Mark): number {
  const formatsOf = (node: PmNode | null) => node && link.removeFromSet(withoutThreads(node));
  const formats = formatsOf(doc.resolve(pos).nodeAfter) ?? [];
  let start = pos;
  for (;;) {
    const { nodeBefore } = doc.resolve(start);
    if (!nodeBefore?.text || !Mark.sameSet(formatsOf(nodeBefore) ?? [], formats)) return start;
    const word = nodeBefore.text.split(WHITESPACE).at(-1) ?? '';
    start -= word.length;
    if (word !== nodeBefore.text) return start;
  }
}

function linkWordAt(tr: Transaction, caret: number, addresses: readonly LinkRun[]): boolean {
  const run = linksTouching(tr.doc, { from: caret, to: caret }).find(
    (link) => link.from <= caret && caret < link.to,
  );
  const before = addresses.filter(({ link }) => run?.link.eq(link)).map(({ words }) => words);
  if (!run || before.length === 0) return false;
  const { link, to } = run;
  if (link.attrs.linkStyle === 'inline' && before.includes(run.words)) return false;
  if (run.from < caret && !before.some(addressOf)) return false;
  const isEmail = String(link.attrs.href).startsWith('mailto:');
  const foreign = isEmail ? NOT_IN_AN_EMAIL_ADDRESS : NOT_IN_THE_HEAD_OF_A_WEB_ADDRESS;
  const start = startOfWord(tr.doc, Math.min(run.from, caret), link);
  const head = tr.doc.textBetween(start, caret, ' ', ' ').split(foreign).at(-1) ?? '';
  const from = [start, caret - head.length, run.from, caret]
    .sort((a, b) => a - b)
    .find((pos) => linkAsItsAddress(tr, { from: pos, to }, link));
  if (from === undefined) return false;
  if (run.from < from) tr.removeMark(run.from, from, link);
  return from < caret;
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
    const behind = restOfAddress(textBehind(tr.doc, end, formats));
    const address = detectGfmLinkToken(run.words + behind);
    const added = address?.text.slice(run.words.length);
    if (!address || !added || address.href !== href + added) continue;
    const attrs = { href: address.href, linkStyle: bareStyle(address.href) };
    tr.addMark(run.from, run.from + address.text.length, run.link.type.create(attrs));
  }
}

function typedRestOfAddress(address: string, typed: string): string {
  const end = endOfTypedAddress(address + typed) - address.length;
  return end < 0 ? typed : typed.slice(0, end);
}

function followAddresses(
  tr: Transaction,
  { from, to }: Range,
  typed: string,
  { isTyped, isPutRight }: { readonly isTyped: boolean; readonly isPutRight: boolean },
  addresses: readonly LinkRun[],
): void {
  for (const run of linksTouching(tr.doc, { from, to })) {
    const { link } = run;
    if (!addresses.some((address) => address.link.eq(link))) continue;
    const upTo = (end: number) => tr.doc.textBetween(run.from, end, ' ', ' ');
    const before = detectGfmLinkToken(upTo(from));
    const behind = upTo(from).slice(before?.text.length);
    const rest = restOfAddress(behind + typed).slice(behind.length);
    const goesOn = isTyped ? typedRestOfAddress(upTo(from), rest) : rest;
    const typedOn = isPutRight ? typed.split(WHITESPACE, 1)[0] : goesOn;
    const grows = from >= run.to && typedOn && (before?.text.length ?? 0) <= run.words.length;
    const endsInComposedWord =
      before && to === run.to && tr.getMeta('composition') !== undefined && typedOn !== typed;
    const words = upTo(grows || endsInComposedWord ? from + typedOn.length : run.to);
    if (run.words === words && addresses.some((address) => address.words === words)) continue;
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

export function wholeAddressIn(doc: PmNode, range: Range): Range | undefined {
  if (range.from === range.to) return;
  const run = linkOfWords(doc, range);
  const { from, to } = run ?? range;
  if (from !== range.from || to > range.to) return;
  const words = doc.textBetween(from, to, ' ', ' ');
  const isAddress = addressOf(words) || labelSpellsHref(words, run?.link.attrs.href ?? '');
  return isAddress ? { from, to } : undefined;
}

function leadWhereItReads(tr: Transaction, written: Range): void {
  const isWritten = ({ from, to }: Range) => from < written.to && written.from < to;
  const run = linksTouching(tr.doc, written).find(isWritten);
  if (!run || addressOf(run.words) === run.link.attrs.href) return;
  const { linkStyle } = run.link.attrs;
  linkAsItsAddress(tr, run, run.link.type.create({ linkStyle }));
}

function linkBeside({ selection }: Pick<Transaction, 'selection'>, side: OpenEnd['side']) {
  return selection.empty ? markIn(selection.$from[side]?.marks, 'link') : undefined;
}

export function linkGoingOn(state: EditorState): Mark | undefined {
  const open = openEndKey.getState(state);
  return open ? linkBeside(state, open.side) : undefined;
}

interface Writing {
  isTyping: boolean;
  composesOver: boolean;
}

function settleLinks({ state }: Editor, tr: Transaction, writing: Readonly<Writing>): void {
  const { selection } = state;
  const open = openEndKey.getState(state);
  const openLink = linkGoingOn(state);
  const isComposing = tr.getMeta('composition') !== undefined;
  const isTyped = writing.isTyping;
  const last = tr.steps.findLastIndex((step) => step instanceof ReplaceStep);
  for (const [index, step] of [...tr.steps].entries()) {
    if (!(step instanceof ReplaceStep || step instanceof RemoveMarkStep)) continue;
    const doc = tr.docs[index];
    const from = tr.mapping.slice(index + 1).map(step.from, -1);
    const to = tr.mapping.slice(index).map(step.to);
    const addresses = linksTouching(doc, step).filter((run) => {
      const { href, linkStyle } = run.link.attrs;
      const isLabel = linkStyle === 'inline' && bareStyle(href) !== linkStyle;
      return isAddress(run) && !(isLabel && openLink?.eq(run.link));
    });
    const written = step instanceof ReplaceStep ? step.slice.content : null;
    const text =
      written?.childCount === 1 && written.firstChild?.isText ? written.firstChild : null;
    const typed = text?.text ?? '';
    const isLinked = markIn(text?.marks, 'link') !== undefined;
    const isReplacing = step.from < step.to;
    const isWord = isComposing || LETTERS.test(typed);
    const goesOn = isTyped && (isWord || open?.goesOnWith === 'words');
    const isOverSelection =
      isTyped && index === 0 && selection.from <= step.from && step.to <= selection.to;
    const replaced = wholeAddressIn(doc, isOverSelection ? selection : step);
    const replacesAddress = replaced !== undefined || open?.replacesAddress === true;
    const changed = isReplacing ? linkOfWords(doc, step) : undefined;
    const opened = isReplacing ? changed?.link : markIn(state.storedMarks, 'link');
    const link = opened ?? (goesOn ? openLink : undefined);
    if (text && !isLinked) {
      const isInserted = !state.storedMarks && !tr.getMeta('paste');
      const code = isInserted && codeOfLinkBeside(doc, step.from);
      if (link) tr.addMark(from, to, link);
      else if (code) tr.removeMark(from, to, code);
    } else if (link && written && isNameInPieces(written)) tr.addMark(from, to, link);
    const typedOn = isLinked || markIn(text?.marks, 'code') ? '' : typed;
    const isAtCaret = index === last && tr.selection.empty && to === tr.selection.from;
    const belongsBehind = isAtCaret && linkWordAt(tr, to, addresses);
    const isLastPart = changed && changed.from < step.from;
    const gone = isLastPart ? doc.textBetween(step.from, step.to, ' ', ' ') : '';
    const left = isLastPart ? doc.textBetween(changed.from, step.from, ' ', ' ') : '';
    const isCutBack =
      typed === '' && (WRITTEN_WITHOUT_SPACES.test(left + gone) || ENDS_IN_A_SIGN.test(left));
    const isPutRight =
      isCutBack ||
      WRITTEN_WITHOUT_SPACES.test(gone) ||
      (isComposing && writing.composesOver && gone !== '') ||
      (open?.side === 'nodeBefore' && typed + gone !== '');
    const how = { isTyped, isPutRight };
    followAddresses(tr, { from, to }, belongsBehind ? '' : typedOn, how, addresses);
    const bringsItsLink = isLinked && tr.getMeta('paste');
    if (replacesAddress && text && !bringsItsLink) leadWhereItReads(tr, { from, to });
    const isHere = to === tr.selection.from && (written?.size === 0 || !isReplacing);
    if (!isTyped && !isHere) continue;
    const isGoingOn = isPutRight || WRITTEN_WITHOUT_SPACES.test(typedOn);
    const side = SIDES.find((at) => {
      const beside = linkBeside(tr, at);
      if (!beside) return false;
      return beside.attrs.href === link?.attrs.href || (isGoingOn && at === 'nodeBefore');
    });
    const goesOnWith = open?.goesOnWith ?? (text ? 'words' : 'letters');
    const staysOpen = isCutBack || (isPutRight && isComposing);
    const end = { goesOnWith, replacesAddress };
    if (side) tr.setMeta(openEndKey, { side, ...end });
    else tr.setMeta(openEndKey, staysOpen ? { side: 'nodeBefore', ...end } : null);
  }
}

export function plainWordsIn(doc: PmNode, { from, to }: Range): string | null {
  const pieces: PmNode[] = [];
  doc.nodesBetween(from, to, (node) => {
    if (node.isInline) pieces.push(node);
  });
  const isInNote = ({ marks }: PmNode) => marks.some(({ type }) => type.name === 'comment');
  const isPlain = pieces.every((node) => node.isText && isInNote(node) === isInNote(pieces[0]));
  return isPlain ? doc.textBetween(from, to).replace(/[\r\n]+/g, ' ') : null;
}

export function linkEveryPiece(tr: Transaction, { from, to }: Range, link: Mark) {
  tr.doc.nodesBetween(from, to, (node, at) => {
    if (!node.isInline) return true;
    if (node.isAtom) tr.addMark(Math.max(from, at), Math.min(to, at + node.nodeSize), link);
    else tr.addNodeMark(at, link);
    return false;
  });
}

export function linkNewWords(tr: Transaction, { from, to }: Range, words: string, link: Mark) {
  const format = tr.doc.nodeAt(from)?.marks.filter(({ type }) => !SPELLING_MARKS.has(type.name));
  tr.replaceWith(from, to, tr.doc.type.schema.text(words, link.addToSet(format ?? [])));
}

export function leaveLinkAsWritten(tr: Transaction): Transaction {
  return tr.setMeta(openEndKey, null);
}

function closeEnd({ state, dispatch }: EditorView): void {
  if (openEndKey.getState(state)) dispatch(leaveLinkAsWritten(state.tr));
}

export const LinkEnd = Extension.create<object, Writing>({
  name: 'linkEnd',

  addStorage: () => ({ isTyping: false, composesOver: false }),

  dispatchTransaction({ transaction, next }) {
    const { storedMarks } = transaction;
    const split = splitAddress(transaction);
    if (split) transaction.setMeta(splitAddresses, split);
    if (
      transaction.docChanged &&
      transaction.getMeta(openEndKey) === undefined &&
      isUserIntentOrigin(transaction) &&
      !isHistoryTransaction(transaction)
    ) {
      if (split) {
        const kept = detectGfmLinkToken(split.head)?.text.length ?? 0;
        transaction.removeMark(split.from + kept, split.to, split.link);
      }
      settleLinks(this.editor, transaction, this.storage);
      if (split) {
        const { to, words, head, link } = split;
        const from = to - words.length + head.length;
        if (!transaction.doc.rangeHasMark(from, to, link.type))
          linkAsItsAddress(transaction, { from, to }, link);
      }
      rejoinAddresses(transaction, splitAddresses.getState(this.editor.state) ?? []);
      const { link, commentFile } = transaction.doc.type.schema.marks;
      if (!commentFile) extendAddresses(transaction);
      if (storedMarks && !transaction.storedMarks)
        transaction.setStoredMarks(link.removeFromSet(storedMarks));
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
              storage.composesOver = caret?.isCollapsed === false;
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
