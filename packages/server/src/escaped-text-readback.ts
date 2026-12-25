import type { PmStructuralNode } from '@inkeep/openknowledge-core';
import { Fragment, type Node as PMNode } from '@tiptap/pm/model';

const SPELLING_MARKS = new Set(['escapeMark', 'sourceLiteral']);
const UNPRINTED_MARKS = new Set([...SPELLING_MARKS, 'commentThread']);

const hasSpelling = (node: PmStructuralNode | undefined): boolean =>
  node?.marks?.some(({ type }) => SPELLING_MARKS.has(type)) === true;

const isFormatted = (node: PmStructuralNode | undefined): boolean =>
  node?.marks?.some(({ type }) => !UNPRINTED_MARKS.has(type)) === true;

function collectBlockTexts(
  node: PmStructuralNode,
  accepts: (children: readonly PmStructuralNode[]) => boolean,
  texts: Set<string>,
): Set<string> {
  const children = node.content ?? [];
  if (children.some(({ text }) => text !== undefined)) {
    if (accepts(children)) {
      const text = children.map((child) => child.text ?? '').join('');
      texts.add(text.replace(/\s+/g, ''));
    }
    return texts;
  }
  for (const child of children) collectBlockTexts(child, accepts, texts);
  return texts;
}

export function escapedTextBesideFormatting(page: PmStructuralNode): ReadonlySet<string> {
  return collectBlockTexts(
    page,
    (children) =>
      children.some(
        (child, at) =>
          hasSpelling(child) && [at - 1, at, at + 1].some((near) => isFormatted(children[near])),
      ),
    new Set(),
  );
}

export function readsBackAll(texts: ReadonlySet<string>, reparsed: PmStructuralNode): boolean {
  const read = collectBlockTexts(reparsed, () => true, new Set());
  for (const text of texts) if (!read.has(text)) return false;
  return true;
}

function withoutEscapeMarks(node: PMNode): PMNode {
  if (node.isText) return node.mark(node.type.schema.marks.escapeMark.removeFromSet(node.marks));
  return node.copy(Fragment.fromArray(node.children.map(withoutEscapeMarks)));
}

function escapedOffsets(page: PMNode): Set<number> {
  const offsets = new Set<number>();
  page.descendants((node, pos) => {
    if (!node.type.schema.marks.escapeMark.isInSet(node.marks)) return;
    for (let at = pos; at < pos + node.nodeSize; at++) offsets.add(at);
  });
  return offsets;
}

export function readsBackAsPage(read: PMNode, page: PMNode, readPrint: () => PMNode): boolean {
  const shown = withoutEscapeMarks(page).content;
  if (!withoutEscapeMarks(read).content.eq(shown)) return false;
  const written = escapedOffsets(read);
  const unwritten = [...escapedOffsets(page)].filter((at) => !written.has(at));
  if (unwritten.length === 0) return true;
  const print = readPrint();
  const printed = escapedOffsets(print);
  return withoutEscapeMarks(print).content.eq(shown) && !unwritten.some((at) => printed.has(at));
}
