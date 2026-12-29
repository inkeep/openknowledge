import type * as Y from 'yjs';
import { LIFECYCLE_ROOT, REPLACEMENT_KEY, RESTORE_KEY } from '../constants/doc-lifecycle.ts';

export function markRestored(doc: Y.Doc): void {
  doc.getMap(LIFECYCLE_ROOT).set(RESTORE_KEY, crypto.randomUUID());
}

export function markReplaced(doc: Y.Doc): void {
  const page = doc.getXmlFragment('default');
  const changed = new Set<string>();
  const transaction = page.doc?._transaction;
  if (transaction) {
    for (const type of transaction.changed.keys()) {
      const block = enclosingBlock(type, page);
      if (block) changed.add(blockKey(block));
    }
  }
  doc.getMap(LIFECYCLE_ROOT).set(REPLACEMENT_KEY, [...changed]);
}

export function enclosingBlock(type: Y.Item['parent'], page: Y.XmlFragment): Y.Item | undefined {
  while (type && '_item' in type && type._item) {
    if (type._item.parent === page) return type._item;
    type = type._item.parent;
  }
  return undefined;
}

export function blockKey({ id }: Y.Item): string {
  return `${id.client}:${id.clock}`;
}

export function endStepsAtRestore(
  undoManager: Y.UndoManager,
  onReplacement: (transaction: Y.Transaction, changedBlocks: unknown) => void = () =>
    undoManager.clear(),
): () => void {
  const lifecycle = undoManager.doc.getMap(LIFECYCLE_ROOT);
  const endSteps = ({ keysChanged, transaction }: Y.YMapEvent<unknown>) => {
    if (keysChanged.has(RESTORE_KEY)) undoManager.clear();
    else if (keysChanged.has(REPLACEMENT_KEY))
      onReplacement(transaction, lifecycle.get(REPLACEMENT_KEY));
  };
  lifecycle.observe(endSteps);
  return () => lifecycle.unobserve(endSteps);
}
