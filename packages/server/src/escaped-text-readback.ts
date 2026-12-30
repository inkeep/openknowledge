import { type PmStructuralNode, spellLineEndings } from '@inkeep/openknowledge-core';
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

export function blockTextsOf(node: PmStructuralNode): ReadonlySet<string> {
  return collectBlockTexts(node, () => true, new Set());
}

export function readsBackAll(texts: ReadonlySet<string>, read: ReadonlySet<string>): boolean {
  for (const text of texts) if (!read.has(text)) return false;
  return true;
}

export function withoutEscapeMarks(node: PMNode): PMNode {
  if (node.isText) return node.mark(node.type.schema.marks.escapeMark.removeFromSet(node.marks));
  return node.copy(Fragment.fromArray(node.children.map(withoutEscapeMarks)));
}

function escapedOffsets(page: PMNode): Set<number> {
  const offsets = new Set<number>();
  let dropped = 0;
  page.descendants((node, pos) => {
    const size = node.isText ? spellLineEndings(node.text ?? '', '\n').length : node.nodeSize;
    if (node.type.schema.marks.escapeMark.isInSet(node.marks))
      for (let at = pos - dropped; at < pos - dropped + size; at++) offsets.add(at);
    if (node.isText) dropped += node.nodeSize - size;
  });
  return offsets;
}

const isPlaceInSource = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && 'start' in value && 'end' in value;

const shownBy = (page: PMNode): string =>
  JSON.stringify(withoutEscapeMarks(page).content, (key, value) => {
    if (typeof value === 'string') return spellLineEndings(value, '\n');
    return key === 'position' && isPlaceInSource(value) ? undefined : value;
  });

export function readsBackAsPage(read: PMNode, page: PMNode, readPrint: () => PMNode): boolean {
  const [shown, readAs] = [shownBy(page), shownBy(read)];
  if (readAs !== shown) return readAs === shownBy(readPrint());
  const written = escapedOffsets(read);
  const unwritten = [...escapedOffsets(page)].filter((at) => !written.has(at));
  if (unwritten.length === 0) return true;
  const print = readPrint();
  const printed = escapedOffsets(print);
  return shownBy(print) === shown && !unwritten.some((at) => printed.has(at));
}
