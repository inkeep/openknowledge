import {
  type Document,
  type Hocuspocus,
  IncomingMessage,
  MessageType,
  OutgoingMessage,
  type WebSocketLike,
} from '@hocuspocus/server';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { writeVarUint } from 'lib0/encoding';
import { Awareness, applyAwarenessUpdate } from 'y-protocols/awareness';
import { messageYjsSyncStep1, writeSyncStep1, writeSyncStep2 } from 'y-protocols/sync';
import * as Y from 'yjs';

const SOCKET_OPEN = 1;
const SOCKET_CLOSING = 2;
const SOCKET_CLOSED = 3;

const openedWindows = new Set<{ leave(): void }>();

export async function until(check: () => boolean, label: string): Promise<void> {
  for (let turn = 0; turn < 10_000; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (check()) return;
  }
  throw new Error(`Never saw ${label}`);
}

export function clientsIn(awarenessUpdate: Uint8Array): number[] {
  const decoder = createDecoder(awarenessUpdate);
  return Array.from({ length: readVarUint(decoder) }, () => {
    const clientId = readVarUint(decoder);
    readVarUint(decoder);
    readVarString(decoder);
    return clientId;
  });
}

export function openWindow(
  hocuspocus: Hocuspocus,
  documentName: string,
  index: number,
  token = '',
) {
  const address = `${documentName}\0window-${index}`;
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const received: string[] = [];
  const textAfterUpdate: string[] = [];
  const presence: Record<string, unknown>[] = [];
  const heard: (string | number[])[] = [];
  let atAcknowledgement: Uint8Array | undefined;
  let bytes = 0;
  let readyState = SOCKET_OPEN;
  const text = () => doc.getText('source').toString();
  const connection = hocuspocus.handleConnection(
    {
      get readyState() {
        return readyState;
      },
      close() {},
      send(data: Parameters<WebSocketLike['send']>[0]) {
        if (!(data instanceof Uint8Array)) return;
        bytes += data.byteLength;
        const message = new IncomingMessage(data);
        if (message.readVarString() !== address) throw new Error('A message for another window');
        const type = message.readVarUint();
        if (type === MessageType.Sync) {
          if (message.readVarUint() === messageYjsSyncStep1) return;
          Y.applyUpdate(doc, message.readVarUint8Array());
          textAfterUpdate.push(text());
          received.push('update');
        } else if (type === MessageType.Awareness) {
          const states = message.readVarUint8Array();
          applyAwarenessUpdate(awareness, states, null);
          heard.push(clientsIn(states));
          presence.push(...awareness.getStates().values());
          received.push('presence');
        } else if (type === MessageType.SyncStatus) {
          const saved = message.readVarUint() === 1;
          atAcknowledgement = Y.encodeStateVector(doc);
          received.push(saved ? 'acknowledged' : 'refused');
        } else if (type === MessageType.Stateless) heard.push(message.readVarString());
        else if (type === MessageType.CLOSE) received.push('closed');
      },
    },
    new Request('http://localhost/collab'),
  );
  const auth = new IncomingMessage(new Uint8Array());
  auth.writeVarString(address);
  auth.writeVarUint(MessageType.Auth);
  auth.writeVarUint(0);
  auth.writeVarString(token);
  connection.handleMessage(auth.toUint8Array());
  const sendAndAwaitReceipt = async (message: OutgoingMessage) => {
    const seen = received.length;
    connection.handleMessage(message.toUint8Array());
    await until(() => received.indexOf('acknowledged', seen) >= 0, 'an acknowledgement');
  };
  const window = {
    received,
    textAfterUpdate,
    presence,
    text,
    stateAtAcknowledgement: () => atAcknowledgement,
    stateOf: (clientId: number) => awareness.getStates().get(clientId),
    async type(typed: string) {
      const before = Y.encodeStateVector(doc);
      write(doc, typed);
      await sendAndAwaitReceipt(
        new OutgoingMessage(address)
          .createSyncMessage()
          .writeUpdate(Y.encodeStateAsUpdate(doc, before)),
      );
    },
    bytes: () => bytes,
    sync() {
      const request = new OutgoingMessage(address).createSyncMessage();
      writeSyncStep1(request.encoder, doc);
      connection.handleMessage(request.toUint8Array());
    },
    clientId: doc.clientID,
    heard,
    askWhoIsHere(...clients: number[]) {
      const question = new OutgoingMessage(address).writeQueryAwareness();
      for (const clientId of clients) writeVarUint(question.encoder, clientId);
      connection.handleMessage(question.toUint8Array());
    },
    announce(user: string) {
      awareness.setLocalState({ user });
      connection.handleMessage(
        new OutgoingMessage(address)
          .createAwarenessUpdateMessage(awareness, [doc.clientID])
          .toUint8Array(),
      );
    },
    users: (): string[] =>
      [...awareness.getStates().values()].flatMap(({ user }) => user ?? []).sort(),
    async returnWith(typedWhileAway: string) {
      write(doc, typedWhileAway);
      const everything = new OutgoingMessage(address).createSyncMessage();
      writeSyncStep2(everything.encoder, doc);
      await sendAndAwaitReceipt(everything);
    },
    startLeaving() {
      readyState = SOCKET_CLOSING;
    },
    leave() {
      readyState = SOCKET_CLOSED;
      connection.handleClose();
      doc.destroy();
    },
  };
  openedWindows.add(window);
  return window;
}

export type CollabWindow = ReturnType<typeof openWindow>;

export async function openWindows(
  hocuspocus: Hocuspocus,
  documentName: string,
  count: number,
  token = '',
) {
  const windows = Array.from({ length: count }, (_, index) =>
    openWindow(hocuspocus, documentName, index, token),
  );
  await until(() => windowsOn(hocuspocus, documentName) === count, `${count} open windows`);
  const document = hocuspocus.documents.get(documentName);
  const [first] = windows;
  if (document === undefined || first === undefined) throw new Error(`${documentName} is not open`);
  for (const { received, textAfterUpdate, presence } of windows)
    for (const seen of [received, textAfterUpdate, presence]) seen.length = 0;
  return { windows, document, first };
}

export function leaveAllWindows(): void {
  for (const { leave } of openedWindows) leave();
  openedWindows.clear();
}

export function windowsOn(hocuspocus: Hocuspocus, documentName: string): number {
  return hocuspocus.documents.get(documentName)?.connections.size ?? 0;
}

export function write(document: Document | Y.Doc, typed: string): void {
  const source = document.getText('source');
  source.insert(source.length, typed);
}

export function textsOf(windows: readonly CollabWindow[]): string[] {
  return [...new Set(windows.map(({ text }) => text()))];
}
