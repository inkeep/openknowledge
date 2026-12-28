import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { type Editor, Extension, getMarkRange, type Range } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import type { Mark, Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state';
import { RemoveMarkStep, ReplaceStep } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { WHITESPACE } from '../gfm-autolink-plugin';
import { detectGfmLinkToken } from '../gfm-link-detector';
import { isOwnUndoRedo } from './autonomous-fragment-edit';

interface OpenEnd {
  readonly side: 'nodeBefore' | 'nodeAfter';
  readonly goesOnWith: 'words' | 'letters';
}

interface LinkRun extends Readonly<Range> {
  readonly link: Mark;
  readonly words: string;
}

const BARE_ADDRESS: LinkStyle = 'gfm-autolink';
const CUT_OFF_A_BARE_ADDRESS = /[*_~]$/;
const LETTERS = /^[\p{L}\p{M}\p{N}'’]+$/u;
const LEADING_OUT = /^(?:Arrow|End$)/;
const SIDES = ['nodeBefore', 'nodeAfter'] as const;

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
    else if (linkStyle !== 'autolink')
      linkStyle = CUT_OFF_A_BARE_ADDRESS.test(href) ? 'inline' : BARE_ADDRESS;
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
    if (transaction.docChanged && !isHistoryTransaction(transaction)) {
      settleLinks(this.editor, transaction, this.storage.isTyping);
    }
    next(transaction);
  },

  addProseMirrorPlugins() {
    const { storage } = this;
    return [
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
