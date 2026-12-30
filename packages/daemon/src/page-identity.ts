import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
  LINEAGE_EPOCH_KEY,
  parseDocumentVersion,
} from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';

export function pageEpoch(version: string | null | undefined): string | null {
  return version ? (parseDocumentVersion(version)?.epoch ?? version) : null;
}

export function replicaPage(update: Uint8Array, log?: DaemonLogger) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    const lifecycle = doc.getMap(LIFECYCLE_ROOT);
    const id = lifecycle.get(LINEAGE_DOC_ID_KEY);
    const epoch = lifecycle.get(LINEAGE_EPOCH_KEY);
    return {
      pageId: typeof id === 'string' && id.length > 0 ? id : null,
      epoch: typeof epoch === 'string' && epoch.length > 0 ? epoch : null,
    };
  } catch (error) {
    (log ?? getDaemonLogger('page-identity')).warn(
      { err: error },
      'saved Cloud identity could not be decoded',
    );
    return null;
  } finally {
    doc.destroy();
  }
}
