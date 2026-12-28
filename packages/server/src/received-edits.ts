import type { Connection, Document, Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';

export type ReleaseHeldEdits = (documentName: DocumentPath) => void;

export type SettleReceivedEdits = (documentName: DocumentPath) => Promise<void>;

const closingEdits = new WeakMap<Document, Set<Promise<void>>>();

export function trackClosingEdits(connection: Connection): void {
  connection.onClose((document) => {
    const pending = connection.waitForPendingMessages();
    const closing = closingEdits.get(document) ?? new Set<Promise<void>>();
    closingEdits.set(document, closing);
    closing.add(pending);
    const remove = () => closing.delete(pending);
    void pending.then(remove, remove);
  });
}

export function settleReceivedEditsOf(
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  releaseHeldEdits: ReleaseHeldEdits | undefined,
): SettleReceivedEdits {
  return async (documentName) => {
    releaseHeldEdits?.(documentName);
    const document = hocuspocus.documents.get(documentName);
    if (document === undefined) return;
    await Promise.all([
      ...document.getConnections().map((connection) => connection.waitForPendingMessages()),
      ...(closingEdits.get(document) ?? []),
    ]);
  };
}
