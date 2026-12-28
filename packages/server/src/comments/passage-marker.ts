import type { Document, Hocuspocus } from '@hocuspocus/server';
import { createAnchorResolver } from '@inkeep/openknowledge-core/comments/anchor-search';
import { commentLeafText } from '@inkeep/openknowledge-core/comments/leaf-text';
import type { StoredCommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { CODE_BLOCK_COMMENT_FRAGMENT_FORMAT } from '@inkeep/openknowledge-core/protocol-version';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { initProseMirrorDoc, updateYFragment } from '@tiptap/y-tiptap';
import type * as Y from 'yjs';
import type { AdmissionOwner, DocumentAdmission } from '../document-admission.ts';
import { schema } from '../md-manager.ts';
import { getLogger } from '../runtime-logger.ts';
import { isObserverBridgedDoc } from '../server-observer-extension.ts';
import { OBSERVER_SYNC_ORIGIN, readObservedBridgeState } from '../server-observers.ts';
import { parseDocId } from '../storage/doc-id.ts';
import type { DocRegistry } from '../storage/providers.ts';

const log = getLogger('comments.passages');

const HELD_PAGE_WAIT_MS = 1_000;

type MarkedThread = Pick<StoredCommentThread, 'id' | 'documentId' | 'target'>;

export type PassageMarker = (thread: MarkedThread) => Promise<void>;

interface PassageMarkerOptions {
  readonly hocuspocus: Pick<Hocuspocus, 'openDirectConnection'>;
  readonly registry: Pick<DocRegistry, 'pathForId'>;
  readonly fragmentFormat: number;
  readonly admission: Pick<DocumentAdmission, 'admit' | 'keysForName'>;
  readonly admitDocument?: (
    name: DocumentPath,
    document: Document,
    owner: AdmissionOwner,
  ) => Promise<AdmissionOwner>;
}

export function createPassageMarker({
  hocuspocus,
  registry,
  fragmentFormat,
  admission,
  admitDocument,
}: PassageMarkerOptions): PassageMarker {
  return async (thread) => {
    const docId = parseDocId(thread.documentId);
    const path = registry.pathForId(docId);
    if (path === undefined || !isObserverBridgedDoc(path)) return;
    try {
      const owner = await admission.admit(admission.keysForName(path), 'mutation', {
        deadlineMs: HELD_PAGE_WAIT_MS,
      });
      let page: Awaited<ReturnType<typeof hocuspocus.openDirectConnection>> | undefined;
      try {
        page = await hocuspocus.openDirectConnection(path);
        const { document } = page;
        if (!document) return;
        await admitDocument?.(path, document, owner);
        if (registry.pathForId(docId) === path && readObservedBridgeState(document) === 'clean')
          markPassage(document, thread, fragmentFormat);
      } finally {
        await owner.finish();
        await page?.disconnect();
      }
    } catch (error) {
      log.warn(
        { docId: thread.documentId, threadId: thread.id, err: error },
        'New comment left without a page marker',
      );
    }
  };
}

function markPassage(
  document: Y.Doc,
  { id: threadId, target }: MarkedThread,
  fragmentFormat: number,
): void {
  if (target.kind !== 'text' || target.quote === undefined) return;
  const fragment = document.getXmlFragment('default');
  const { doc, meta } = initProseMirrorDoc(fragment, schema);
  const resolve = createAnchorResolver(doc, { onAmbiguous: 'reject', evidence: 'full' });
  const passage = resolve(target.quote, target);
  if (passage === null) return;
  const { from, to } = passage;
  if (holdsUnmarkableNode(doc, from, to, fragmentFormat)) return;
  const mark = schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId });
  const marked = new Transform(doc).addMark(from, to, mark);
  document.transact(() => {
    updateYFragment(document, fragment, marked.doc, meta);
  }, OBSERVER_SYNC_ORIGIN);
}

function holdsUnmarkableNode(
  doc: PmNode,
  from: number,
  to: number,
  fragmentFormat: number,
): boolean {
  const marksCode = fragmentFormat >= CODE_BLOCK_COMMENT_FRAGMENT_FORMAT;
  let found = false;
  doc.nodesBetween(from, to, (node) => {
    found ||=
      node.type.name === 'codeBlock'
        ? !marksCode
        : (node.isBlock || !node.isAtom) && commentLeafText(node) !== '';
  });
  return found;
}
