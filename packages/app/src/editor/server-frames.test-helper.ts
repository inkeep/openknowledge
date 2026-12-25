import { type HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import {
  createEncoder,
  type Encoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';

const SYNC_KINDS = {
  stateVector: messageYjsSyncStep1,
  snapshot: messageYjsSyncStep2,
  update: messageYjsUpdate,
} as const;

type ServerSyncKind = keyof typeof SYNC_KINDS;

function frame(address: string, type: MessageType, write: (encoder: Encoder) => void) {
  const encoder = createEncoder();
  writeVarString(encoder, address);
  writeVarUint(encoder, type);
  write(encoder);
  return toUint8Array(encoder);
}

export function serverSyncFrame(address: string, kind: ServerSyncKind, payload: Uint8Array) {
  return frame(address, MessageType.Sync, (encoder) => {
    writeVarUint(encoder, SYNC_KINDS[kind]);
    writeVarUint8Array(encoder, payload);
  });
}

export function serverReceiptFrame(address: string, applied = true) {
  return frame(address, MessageType.SyncStatus, (encoder) => writeVarInt(encoder, applied ? 1 : 0));
}

export function serverAuthenticationFrame(address: string, scope: 'read-write' | 'readonly') {
  return frame(address, MessageType.Auth, (encoder) => {
    writeVarUint(encoder, 2);
    writeVarString(encoder, scope);
  });
}

export function serverRefusalFrame(address: string, reason: string) {
  return frame(address, MessageType.Auth, (encoder) => {
    writeVarUint(encoder, 1);
    writeVarString(encoder, reason);
  });
}

export function serverCloseFrame(address: string, reason: string) {
  return frame(address, MessageType.CLOSE, (encoder) => writeVarString(encoder, reason));
}

export function deliver(provider: HocuspocusProvider, data: Uint8Array<ArrayBuffer>): void {
  provider.onMessage(new MessageEvent('message', { data: data.buffer }));
}

export function serverPage(text: string, lineage = 'lineage-one'): Y.Doc {
  const page = new Y.Doc();
  page.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineage);
  page.getText('source').insert(0, text);
  return page;
}

export function receivePageFromServer(provider: HocuspocusProvider, page: Y.Doc): void {
  deliver(
    provider,
    serverSyncFrame(provider.configuration.name, 'snapshot', Y.encodeStateAsUpdate(page)),
  );
  provider.unsyncedChanges = 0;
}
