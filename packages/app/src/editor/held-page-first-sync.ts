import * as Y from 'yjs';

type FragmentChild = ReturnType<Y.XmlFragment['toArray']>[number];

const HELD_PAGE_FIRST_SYNC_ORIGIN = Object.freeze({ kind: 'held-page-first-sync' } as const);

export const HELD_PAGE_MOVE_ORIGIN = Object.freeze({ kind: 'held-page-move' } as const);

export const HELD_PAGE_RESTORE_ORIGIN = Object.freeze({ kind: 'held-page-restore' } as const);

export function shareChanges(one: Y.Doc, other: Y.Doc): () => void {
  const passTo = (receiver: Y.Doc) => (update: Uint8Array, origin: unknown) => {
    if (origin !== HELD_PAGE_MOVE_ORIGIN) Y.applyUpdate(receiver, update, HELD_PAGE_MOVE_ORIGIN);
  };
  const toOther = passTo(other);
  const toOne = passTo(one);
  one.on('update', toOther);
  other.on('update', toOne);
  return () => {
    one.off('update', toOther);
    other.off('update', toOne);
  };
}

export function clientsThatWrote(doc: Y.Doc): ReadonlySet<number> {
  return new Set(Y.decodeStateVector(Y.encodeStateVector(doc)).keys());
}

function authorOf(child: FragmentChild): number | null {
  return child._item?.id.client ?? null;
}

function isEmptyParagraph(child: FragmentChild): boolean {
  return child instanceof Y.XmlElement && child.nodeName === 'paragraph' && child.length === 0;
}

export function isBlankPage(doc: Y.Doc): boolean {
  return (
    doc.getText('source').toString().trim() === '' &&
    doc.getXmlFragment('default').toArray().every(isEmptyParagraph)
  );
}

export function dropServerBlankBesideHeldText(
  doc: Y.Doc,
  writtenHere: ReadonlySet<number>,
): number {
  const fragment = doc.getXmlFragment('default');
  const children = fragment.toArray();
  const keepsHeldText = children.some((child) => {
    const author = authorOf(child);
    return author !== null && writtenHere.has(author);
  });
  if (!keepsHeldText) return 0;
  const blanks = children.flatMap((child, index) => {
    const author = authorOf(child);
    return author !== null && !writtenHere.has(author) && isEmptyParagraph(child) ? [index] : [];
  });
  if (blanks.length === 0) return 0;
  doc.transact(() => {
    for (const index of blanks.toReversed()) fragment.delete(index, 1);
  }, HELD_PAGE_FIRST_SYNC_ORIGIN);
  return blanks.length;
}
