import type { PmStructuralNode } from '@inkeep/openknowledge-core';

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
