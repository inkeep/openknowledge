import { isAllowedLinkUri } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import {
  type MarkdownLinkMatch,
  matchMarkdownLinks,
  matchWikiLinks,
  type WikiLinkMatch,
} from '@inkeep/openknowledge-core/markdown/inline-link';
import { Extension } from '@tiptap/core';
import type { Mark, Node as PmNode, ResolvedPos, Schema } from '@tiptap/pm/model';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { RAW_SOURCE_NODE_TYPES } from './literal-text-context';
import { dispatchAsOwnUndoStep } from './undo-isolation';

const LINK_MARK = 'link';
const IN_OPEN_CODE_RE = /(?:^|[^`\d\p{sc=Latn}\p{sc=Grek}\p{sc=Cyrl}])`[^`\s][^`]*$/u;
const LINK_CLOSERS = [')', ']'];
const ESCAPING_BACKSLASH_RE = /(?<!\\)(?:\\\\)*\\$/;

type LinkMatch = MarkdownLinkMatch | WikiLinkMatch;

interface TypedLink {
  start: number;
  fullMatch: string;
  link: LinkMatch;
}

interface ComposedRange {
  from: number;
  to: number;
  replaced: string;
  open: boolean;
  lost: boolean;
}

function endsLink(text: string): boolean {
  return LINK_CLOSERS.some((closer) => text.endsWith(closer));
}

function endsInsideUnfinishedDestination(text: string): boolean {
  return ['>)', ')'.repeat(text.length)].some((closers) =>
    matchMarkdownLinks(text + closers).some(
      ({ end, titleSuffix }) => end > text.length && !titleSuffix,
    ),
  );
}

function plainTextBefore(parent: PmNode, to: number): string {
  let text = '';
  parent.forEach((node, offset) => {
    if (offset >= to) return;
    const isPlain = node.isText && !node.marks.some(({ type }) => type.spec.code);
    text = isPlain ? text + (node.text ?? '').slice(0, to - offset) : '';
  });
  return text;
}

function isInLiteralText($pos: ResolvedPos): boolean {
  const { type: parent } = $pos.parent;
  if (parent.spec.code || RAW_SOURCE_NODE_TYPES.includes(parent.name)) return true;
  const node = $pos.nodeBefore ?? $pos.nodeAfter;
  return !!node?.marks.some(({ type }) => type.spec.code);
}

function findTypedWikiLink(text: string): WikiLinkMatch | null {
  const link = matchWikiLinks(text).at(-1);
  return link?.end === text.length && !link.embed ? link : null;
}

function findTypedMarkdownLink(text: string): MarkdownLinkMatch | null {
  const link = matchMarkdownLinks(text).at(-1);
  if (link?.end !== text.length) return null;
  const isImage = link.image || link.label.startsWith('![');
  if (isImage || link.label.includes(']') || link.titleSuffix) return null;
  if (!link.label || !link.href) return null;
  if (link.href.startsWith('<') && link.href.endsWith('>')) return null;
  if (!isAllowedLinkUri(link.href)) return null;
  return link;
}

function typedLinkEndingAt($end: ResolvedPos, inserted: string): TypedLink | null {
  if (isInLiteralText($end)) return null;
  const run = plainTextBefore($end.parent, $end.parentOffset) + inserted;
  const link = run.endsWith(']') ? findTypedWikiLink(run) : findTypedMarkdownLink(run);
  if (!link || endsInsideUnfinishedDestination(run)) return null;
  const before = run.slice(0, link.start);
  if (IN_OPEN_CODE_RE.test(run.slice(0, link.start + 1)) || before.includes('$$')) return null;
  if (ESCAPING_BACKSLASH_RE.test(before)) return null;
  const fullMatch = run.slice(link.start);
  return { start: $end.pos + inserted.length - fullMatch.length, fullMatch, link };
}

function sourceUnlessClean(raw: string | null, clean: string | null): string | null {
  return raw === clean ? null : raw;
}

function wikiLinkNode(schema: Schema, link: WikiLinkMatch, marks: readonly Mark[]): PmNode {
  const { target, anchor, alias } = link;
  const attrs = {
    target,
    anchor,
    alias,
    sourceTarget: sourceUnlessClean(link.targetRaw, target),
    sourceAnchor: anchor === null ? null : sourceUnlessClean(link.anchorRaw, anchor),
    sourceAlias: sourceUnlessClean(link.aliasRaw, alias),
  };
  return schema.nodes.wikiLink.create(attrs, null, marks);
}

function collapseToLink(view: EditorView, { start, fullMatch, link }: TypedLink): void {
  if (view.isDestroyed || view.composing) return;
  const { state } = view;
  const markType = state.schema.marks[LINK_MARK];
  if (!markType) return;

  const end = start + fullMatch.length;
  if (start < 0 || end > state.doc.content.size) return;
  if (state.doc.textBetween(start, end) !== fullMatch) return;
  if (state.doc.rangeHasMark(start, end, markType)) return;

  const { selection, storedMarks, tr } = state;
  try {
    if ('href' in link) {
      const labelStart = start + 1;
      const labelEnd = labelStart + link.label.length;
      const sourceUrlForm = link.href.startsWith('<') ? 'angle-bracketed' : null;
      tr.addMark(labelStart, labelEnd, markType.create({ href: link.href, sourceUrlForm }))
        .delete(labelEnd, end)
        .delete(start, labelStart);
    } else {
      const marks = state.doc.nodeAt(start)?.marks ?? [];
      tr.replaceRangeWith(start, end, wikiLinkNode(state.schema, link, marks));
    }
    if (selection.empty && selection.from === end) {
      tr.setStoredMarks(storedMarks ?? selection.$from.marks());
    }
    dispatchAsOwnUndoStep(view, tr);
  } catch (err) {
    console.warn('[inline-link-rule] collapse dispatch failed', { start, fullMatch }, err);
  }
}

function mapComposedRange(range: ComposedRange, transactions: readonly Transaction[]): void {
  for (const { mapping } of transactions) {
    const from = mapping.mapResult(range.from, -1);
    const to = mapping.mapResult(range.to, range.open ? 1 : -1);
    range.lost ||= from.deleted || (!range.open && to.deleted);
    range.from = from.pos;
    range.to = to.pos;
  }
}

function widenComposedRange(range: ComposedRange, doc: PmNode, from: number, to: number): void {
  const before = from < range.from ? doc.textBetween(from, range.from) : '';
  const after = to > range.to ? doc.textBetween(range.to, to) : '';
  range.replaced = before + range.replaced + after;
  range.from = Math.min(range.from, from);
  range.to = Math.max(range.to, to);
}

function sharedSuffixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a.at(-1 - length) === b.at(-1 - length)) {
    length++;
  }
  return length;
}

function linkComposedText(view: EditorView, { from, to, replaced, lost }: ComposedRange): void {
  if (lost || to <= from || view.isDestroyed || view.composing) return;
  const { doc } = view.state;
  const composed = doc.textBetween(from, to);
  if (!endsLink(composed) || composed === replaced) return;
  const typed = typedLinkEndingAt(doc.resolve(to), '');
  if (!typed || typed.fullMatch.length <= sharedSuffixLength(composed, replaced)) return;
  collapseToLink(view, typed);
}

export const InlineLinkInputRule = Extension.create({
  name: 'inlineLinkInputRule',

  addProseMirrorPlugins() {
    const tracked = new Set<ComposedRange>();
    let current: ComposedRange | null = null;
    return [
      new Plugin({
        appendTransaction(transactions) {
          for (const range of tracked) mapComposedRange(range, transactions);
          return null;
        },
        props: {
          handleTextInput(view, from, to, text) {
            if (view.composing) {
              if (current) widenComposedRange(current, view.state.doc, from, to);
              return false;
            }
            if (!endsLink(text)) return false;
            const typed = typedLinkEndingAt(view.state.doc.resolve(from), text);
            if (typed) queueMicrotask(() => collapseToLink(view, typed));
            return false;
          },
          handleDOMEvents: {
            compositionstart(view) {
              if (current) tracked.delete(current);
              current = null;
              queueMicrotask(() => {
                if (current || view.isDestroyed) return;
                const { from, to } = view.state.selection;
                const replaced = view.state.doc.textBetween(from, to);
                current = { from, to, replaced, open: true, lost: false };
                tracked.add(current);
              });
              return false;
            },
            compositionend(view) {
              const ended = current;
              current = null;
              if (!ended) return false;
              ended.open = false;
              setTimeout(() => {
                tracked.delete(ended);
                linkComposedText(view, ended);
              });
              return false;
            },
          },
        },
      }),
    ];
  },
});
