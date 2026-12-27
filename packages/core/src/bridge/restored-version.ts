import type * as Y from 'yjs';
import { LIFECYCLE_ROOT, RESTORE_KEY } from '../constants/doc-lifecycle.ts';

export function markRestored(doc: Y.Doc): void {
  doc.getMap(LIFECYCLE_ROOT).set(RESTORE_KEY, crypto.randomUUID());
}

export function endStepsAtRestore(undoManager: Y.UndoManager): () => void {
  const lifecycle = undoManager.doc.getMap(LIFECYCLE_ROOT);
  const endSteps = ({ keysChanged }: Y.YMapEvent<unknown>) => {
    if (keysChanged.has(RESTORE_KEY)) undoManager.clear();
  };
  lifecycle.observe(endSteps);
  return () => lifecycle.unobserve(endSteps);
}
