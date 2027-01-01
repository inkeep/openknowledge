import { MessageType } from '@hocuspocus/provider';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
  LINEAGE_EPOCH_KEY,
  MarkdownManager,
  parsedBodyOf,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { createDecoder, peekVarUint, readVarString, readVarUint } from 'lib0/decoding';
import {
  createEncoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
} from 'lib0/encoding';
import { onTestFinished } from 'vitest';
import { messageYjsSyncStep1, readSyncMessage, writeSyncStep1 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { FakeCollabSocket } from '@/lib/fake-collab-socket.test-helper';

const markdown = new MarkdownManager({
  extensions: sharedExtensions,
  unknownComponents: 'source',
});
const schema = getSchema(sharedExtensions);

export function writeBlocks(document: Y.Doc, text: string): void {
  updateYFragment(
    document,
    document.getXmlFragment('default'),
    schema.nodeFromJSON(markdown.parseWithFallback(parsedBodyOf(text))),
    { mapping: new Map(), isOMark: new Map() },
  );
}

export interface ServedDocuments {
  readonly documents: Map<string, Y.Doc>;
  readonly heldAnswers: Map<string, Promise<void>>;
  receivesTyping: boolean;
  stampsLineage: boolean;
}

export const servedDocuments = (): ServedDocuments => ({
  documents: new Map(),
  heldAnswers: new Map(),
  receivesTyping: true,
  stampsLineage: false,
});

export function brainDocumentSocket(
  text: string | ((documentPath: string) => string),
  onOpen: (socket: FakeCollabSocket) => void = () => {},
  idAt: (documentPath: string) => string | undefined = () => undefined,
  served = servedDocuments(),
  documentOpened: (documentPath: string, document: Y.Doc) => Promise<void> | void = () => {},
): typeof WebSocket {
  const { documents, heldAnswers } = served;
  const sockets: FakeCollabSocket[] = [];
  onTestFinished(() => {
    for (const socket of sockets) socket.close();
    for (const document of documents.values()) document.destroy();
  });
  class BrainSocket extends FakeCollabSocket {
    constructor(url: string | URL) {
      super(String(url));
      sockets.push(this);
      this.answerPings = true;
      queueMicrotask(() => {
        this.open();
        onOpen(this);
      });
    }

    override send(data: unknown): void {
      super.send(data);
      if (!(data instanceof Uint8Array)) return;
      const decoder = createDecoder(data);
      const routingKey = readVarString(decoder);
      const kind = readVarUint(decoder);
      const encoder = createEncoder();
      writeVarString(encoder, routingKey);
      writeVarUint(encoder, kind);
      if (kind === MessageType.Auth) {
        writeVarUint(encoder, 2);
        writeVarString(encoder, 'read-write');
      } else if (kind === MessageType.Sync) {
        if (!served.receivesTyping && peekVarUint(decoder) !== messageYjsSyncStep1) return;
        const [documentPath = ''] = routingKey.split('\u0000', 1);
        const id = idAt(documentPath);
        const page = id ?? documentPath;
        let document = documents.get(page);
        if (document === undefined) {
          document = new Y.Doc();
          const body = typeof text === 'string' ? text : text(documentPath);
          writeBlocks(document, body);
          document.getText('source').insert(0, body);
          if (id !== undefined) document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, id);
          if (served.stampsLineage)
            document.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, crypto.randomUUID());
          documents.set(page, document);
          const held = documentOpened(documentPath, document);
          if (held !== undefined) heldAnswers.set(page, held);
        }
        const syncKind = readSyncMessage(decoder, encoder, document, this);
        if (syncKind !== messageYjsSyncStep1) {
          const acknowledgement = createEncoder();
          writeVarString(acknowledgement, routingKey);
          writeVarUint(acknowledgement, MessageType.SyncStatus);
          writeVarInt(acknowledgement, 1);
          this.receive(toUint8Array(acknowledgement).buffer);
          return;
        }
        const serverSyncRequest = createEncoder();
        writeVarString(serverSyncRequest, routingKey);
        writeVarUint(serverSyncRequest, MessageType.Sync);
        writeSyncStep1(serverSyncRequest, document);
        const answer = () => {
          this.receive(toUint8Array(encoder).buffer);
          this.receive(toUint8Array(serverSyncRequest).buffer);
        };
        const held = heldAnswers.get(page);
        if (held === undefined) queueMicrotask(answer);
        else void held.then(answer);
        return;
      } else return;
      queueMicrotask(() => this.receive(toUint8Array(encoder).buffer));
    }
  }
  return BrainSocket as unknown as typeof WebSocket;
}
