import { type beforeSyncPayload, OutgoingMessage } from '@hocuspocus/server';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { messageYjsUpdate } from 'y-protocols/sync';
import { getLogger } from './runtime-logger.ts';
import { type CollaborationPersistence, MissingEarlierEditError } from './storage/providers.ts';

const log = getLogger('missing-earlier-edit');

export function askingForMissingEdits(
  persistence: Pick<CollaborationPersistence, 'extension'>,
): Pick<CollaborationPersistence, 'extension'> {
  const { extension } = persistence;
  const { beforeSync } = extension;
  if (beforeSync === undefined) return persistence;
  const notTaken = new WeakSet<beforeSyncPayload['connection']>();
  return {
    extension: {
      ...extension,
      async beforeSync(payload) {
        try {
          return await beforeSync.call(extension, payload);
        } catch (error) {
          if (!(error instanceof MissingEarlierEditError)) throw error;
          const { connection, document, documentName, type } = payload;
          if (connection.readOnly) return;
          log.warn({ documentName, type }, 'An edit arrived without an earlier one it builds on');
          const answer = new OutgoingMessage(connection.messageAddress);
          if (type !== messageYjsUpdate) {
            answer.writePermissionDenied(COLLABORATION_REJECTION.documentOpenTooLarge);
            connection.send(answer.toUint8Array());
            throw error;
          }
          // UPSTREAM(@hocuspocus/server@4.6.0): MessageReceiver reads connection.readOnly after beforeSync resolves and then answers SyncStatus(false) instead of applying or broadcasting the frame.
          connection.readOnly = true;
          notTaken.add(connection);
          connection.send(
            answer.createSyncMessage().writeFirstSyncStepFor(document).toUint8Array(),
          );
        }
      },
      async afterHandleMessage({ connection }) {
        if (notTaken.delete(connection)) connection.readOnly = false;
      },
    },
  };
}
