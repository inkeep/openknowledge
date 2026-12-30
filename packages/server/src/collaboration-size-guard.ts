import { type beforeSyncPayload, type Extension, OutgoingMessage } from '@hocuspocus/server';
import {
  documentSourceBytes,
  growsPastPageLine,
  isDocumentOverOpenByteLimit,
} from '@inkeep/openknowledge-core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { AsyncMutex } from './async-mutex.ts';
import { isReservedForUserTree, isTextOnlyDoc } from './cc1-broadcast.ts';
import { acquireDocumentMutation } from './document-mutation.ts';
import { mdManager, schema } from './md-manager.ts';
import { estimatedStateBytes, UNLOADED_RESIDENT_HEAP_BYTES } from './resident-heap-estimate.ts';
import {
  ResidentLimitError,
  ResidentPageSizeLimitError,
  type ResidentSlots,
} from './resident-limit.ts';
import { getLogger } from './runtime-logger.ts';
import {
  appliedUpdateStateGrowthBound,
  MAX_DOCUMENT_STATE_BYTES,
} from './storage/document-size.ts';
import { withSpan } from './telemetry-api.ts';
import { isYjsUpdateIntegrated } from './yjs-update-integrated.ts';

interface PageGrowth {
  readonly after: number;
  readonly stateBytes: number;
}

const MAX_ESTIMATED_FRAME_BYTES = 1024;

function newlineCount(text: string): number {
  let count = 0;
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) count++;
  return count;
}

function editorBodyMarkdown(fragment: Y.XmlFragment): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
}

function previewGrowth(
  documentName: string,
  document: Y.Doc,
  update: Uint8Array,
  current: string,
  currentBytes: number,
  releasesHeldBack: boolean,
  projectedStateBytes: number | undefined,
): PageGrowth {
  const preview = new Y.Doc({ gc: false });
  try {
    const snapshot = Y.encodeStateAsUpdate(document);
    Y.applyUpdate(preview, snapshot);
    preview.gc = document.gc;
    let fragmentChanged = false;
    preview.getXmlFragment('default').observeDeep(() => {
      fragmentChanged = true;
    });
    Y.applyUpdate(preview, update);
    const stateBytes = projectedStateBytes ?? Y.encodeStateAsUpdate(preview).byteLength;
    if (growsPastPageLine(snapshot.byteLength, stateBytes, MAX_DOCUMENT_STATE_BYTES))
      throw new ResidentPageSizeLimitError(
        documentName,
        stateBytes,
        true,
        MAX_DOCUMENT_STATE_BYTES,
      );
    let growth = documentSourceBytes(preview.getText('source').toString()) - currentBytes;
    if ((fragmentChanged || releasesHeldBack) && !isTextOnlyDoc(documentName)) {
      const before = editorBodyMarkdown(document.getXmlFragment('default'));
      const after = editorBodyMarkdown(preview.getXmlFragment('default'));
      growth += documentSourceBytes(after) - documentSourceBytes(before);
      if (current.includes('\r\n')) growth += newlineCount(after) - newlineCount(before);
    }
    return { after: currentBytes + growth, stateBytes };
  } finally {
    preview.destroy();
  }
}

export const RICH_TEXT_BYTES_PER_FRAME_BYTE = 2;

class EstimatedPageGrowthRefusal extends ResidentPageSizeLimitError {
  readonly estimatedSize: number;

  constructor(documentName: string, size: number, estimatedSize: number) {
    super(documentName, size, true);
    this.estimatedSize = estimatedSize;
  }
}

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;

function releasesPendingStructs(document: Y.Doc, decoded: DecodedUpdate): boolean {
  const pending = document.store.pendingStructs;
  if (pending === null) return false;
  for (const [client, clock] of pending.missing)
    if (clock < Y.getState(document.store, client)) return true;
  return decoded.structs.some((struct) => {
    const missing = pending.missing.get(struct.id.client);
    return (
      missing !== undefined &&
      struct.id.clock <= missing &&
      missing < struct.id.clock + struct.length
    );
  });
}

function deletesKnownContent(document: Y.Doc, decoded: DecodedUpdate): boolean {
  for (const [client, ranges] of decoded.ds.clients) {
    if (ranges.some(({ clock }) => clock < Y.getState(document.store, client))) return true;
  }
  return false;
}

export type ReclaimResidentDocuments = (
  satisfied: () => boolean,
  documentName: string,
) => Promise<boolean>;

async function admitGrowth(
  documentName: string,
  document: Y.Doc,
  update: Uint8Array,
  decoded: DecodedUpdate,
  residentSlots: ResidentSlots | undefined,
  reclaim: ReclaimResidentDocuments | undefined,
): Promise<void> {
  const bound = appliedUpdateStateGrowthBound(update, decoded);
  let stateBytes = estimatedStateBytes(document, bound);
  const overStateLimit = stateBytes > MAX_DOCUMENT_STATE_BYTES;
  const releasesHeldBack = releasesPendingStructs(document, decoded);
  const canShrink = deletesKnownContent(document, decoded) || document.store.pendingDs !== null;
  if (overStateLimit && !canShrink && !releasesHeldBack)
    throw new ResidentPageSizeLimitError(documentName, stateBytes, true, MAX_DOCUMENT_STATE_BYTES);

  const canGrowSource =
    releasesHeldBack || decoded.structs.some((struct) => struct instanceof Y.Item);
  if (!canGrowSource && stateBytes <= UNLOADED_RESIDENT_HEAP_BYTES) return;
  const current = document.getText('source').toString();
  const before = documentSourceBytes(current);
  const needsStatePreview = overStateLimit || releasesHeldBack;
  const needsPreview =
    needsStatePreview ||
    (canGrowSource &&
      (update.byteLength > MAX_ESTIMATED_FRAME_BYTES || isDocumentOverOpenByteLimit(before)));
  let after = before;
  if (canGrowSource && !needsPreview) {
    after += update.byteLength * (isTextOnlyDoc(documentName) ? 1 : RICH_TEXT_BYTES_PER_FRAME_BYTE);
    if (growsPastPageLine(before, after))
      throw new EstimatedPageGrowthRefusal(documentName, before, after);
  }

  const fits = () =>
    residentSlots === undefined ||
    residentSlots.growthFits(documentName, before, after, stateBytes);
  const fitsEstimate = !needsStatePreview && fits();
  if (!needsPreview && fitsEstimate) return;
  const measureState =
    needsStatePreview || (canShrink && !fitsEstimate && stateBytes > UNLOADED_RESIDENT_HEAP_BYTES);
  if (needsPreview || canShrink) {
    ({ after, stateBytes } = previewGrowth(
      documentName,
      document,
      update,
      current,
      before,
      releasesHeldBack,
      measureState ? undefined : stateBytes,
    ));
    if (canGrowSource && growsPastPageLine(before, after))
      throw new ResidentPageSizeLimitError(documentName, after, true);
    if (fits()) return;
  }
  if (!measureState && stateBytes > UNLOADED_RESIDENT_HEAP_BYTES) {
    stateBytes = estimatedStateBytes(document, bound, UNLOADED_RESIDENT_HEAP_BYTES);
    if (fits()) return;
  }
  if (reclaim !== undefined && (await reclaim(fits, documentName))) return;
  throw new ResidentLimitError();
}

const log = getLogger('collaboration-size-guard');

export function createCollaborationSizeGuard(
  residentSlots?: () => ResidentSlots,
  admitSync?: (frame: beforeSyncPayload) => Promise<boolean>,
  reclaim?: ReclaimResidentDocuments,
): Extension {
  const brainMutation = new AsyncMutex();
  const releases = new WeakMap<beforeSyncPayload['connection'], () => void>();
  return {
    async afterLoadDocument({ document, documentName }) {
      if (!isReservedForUserTree(documentName)) estimatedStateBytes(document);
    },
    async beforeSync(frame) {
      const { documentName, document, connection, type, payload } = frame;
      if (
        isReservedForUserTree(documentName) ||
        (type !== messageYjsSyncStep2 && type !== messageYjsUpdate)
      )
        return;
      if (admitSync !== undefined && !(await admitSync(frame))) return;
      const releaseDocument = await withSpan(
        'collaboration.document_lock_wait',
        { attributes: { 'doc.name': documentName } },
        () => acquireDocumentMutation(document),
      );
      let releaseBrain: (() => void) | undefined;
      let decoded: ReturnType<typeof Y.decodeUpdate>;
      try {
        decoded = Y.decodeUpdate(payload);
        if (
          isYjsUpdateIntegrated(document, decoded) &&
          !releasesPendingStructs(document, decoded)
        ) {
          releaseDocument();
          return;
        }
        releaseBrain = await withSpan(
          'collaboration.brain_lock_wait',
          { attributes: { 'doc.name': documentName } },
          () => brainMutation.acquire(),
        );
      } catch (error) {
        releaseDocument();
        throw error;
      }
      const release = () => {
        releaseBrain?.();
        releaseDocument();
      };
      releases.set(connection, release);
      try {
        await admitGrowth(documentName, document, payload, decoded, residentSlots?.(), reclaim);
      } catch (error) {
        releases.delete(connection);
        release();
        if (error instanceof ResidentPageSizeLimitError || error instanceof ResidentLimitError) {
          log.warn(
            {
              documentName,
              reason: error.reason,
              ...(error instanceof ResidentPageSizeLimitError
                ? { size: error.size, limit: error.limit }
                : {}),
              ...(error instanceof EstimatedPageGrowthRefusal
                ? { estimatedSize: error.estimatedSize }
                : {}),
            },
            'Live collaboration growth exceeds the resident limit',
          );
          connection.send(
            new OutgoingMessage(connection.messageAddress)
              .writePermissionDenied(error.reason)
              .toUint8Array(),
          );
        }
        throw error;
      }
    },
    async afterHandleMessage({ connection }) {
      const release = releases.get(connection);
      releases.delete(connection);
      release?.();
    },
  };
}
