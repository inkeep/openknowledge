import { EditorState as MarkdownState, type TransactionSpec } from '@codemirror/state';
import { type Connection, Hocuspocus, MessageType } from '@hocuspocus/server';
import { sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor, getExtensionField } from '@tiptap/core';
import { EditorState, type Plugin } from '@tiptap/pm/state';
import { initProseMirrorDoc, ySyncPlugin, yUndoPlugin, yUndoPluginKey } from '@tiptap/y-tiptap';
import * as encoding from 'lib0/encoding';
import { assert, expect, onTestFinished, vi } from 'vitest';
import { writeUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from '../../../server/src/bridge-intake.ts';
import { mdManager, schema } from '../../../server/src/md-manager.ts';
import {
  createServerObserverExtension,
  readBridgeAttachment,
} from '../../../server/src/server-observer-extension.ts';
import { settlePendingFragmentForPublication } from '../../../server/src/server-observers.ts';
import {
  markdownChanges,
  regionsOf,
  SourceText,
  writeEditorChanges,
} from '../../src/components/text-source-collab';
import { BlockMover } from '../../src/editor/extensions/block-mover';
import { FormattingShortcuts } from '../../src/editor/extensions/formatting-shortcuts';
import { LinkEnd } from '../../src/editor/extensions/link-end';
import { SourceDirtyObserver } from '../../src/editor/extensions/source-dirty-observer';
import { StepsEndAtRestore } from '../../src/editor/extensions/steps-end-at-restore';
import { TableRowEnter } from '../../src/editor/extensions/table-row-enter';
import { PageHistory } from '../../src/editor/page-history';
import { createSourceUndoFlipTracker } from '../../src/editor/source-undo-mode-flip';

function message(type: MessageType, write: (encoder: encoding.Encoder) => void) {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, 'a.md');
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

async function openOnServer(clientID: number, saved: Uint8Array) {
  const joined = Promise.withResolvers<Connection>();
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          document.clientID = clientID;
          Y.applyUpdate(document, saved);
        },
        async connected({ connection }) {
          joined.resolve(connection);
        },
      },
      createServerObserverExtension({ mdManager, schema }),
    ],
  });
  const connection = await hocuspocus.openDirectConnection('a.md');
  onTestFinished(() => connection.disconnect());
  const { document } = connection;
  assert(document && readBridgeAttachment(document) === 'attached');
  const join = async () => {
    const socket = hocuspocus.handleConnection(
      { readyState: 1, send() {}, close() {} },
      new Request('http://localhost/collab'),
    );
    onTestFinished(() => socket.handleClose());
    socket.handleMessage(
      message(MessageType.Auth, (encoder) => {
        encoding.writeVarUint(encoder, 0);
        encoding.writeVarString(encoder, '');
      }),
    );
    const writer = await joined.promise;
    const serverErrors = vi.spyOn(console, 'error');
    onTestFinished(() => serverErrors.mockRestore());
    return async (update: Uint8Array) => {
      socket.handleMessage(message(MessageType.Sync, (encoder) => writeUpdate(encoder, update)));
      await writer.waitForPendingMessages();
      expect(serverErrors, 'The server failed on an edit').not.toHaveBeenCalled();
    };
  };
  return { server: document, join };
}

export async function openPage(id: number, text: string) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_000_000 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let seed = id * 7919 + 13;
  function drawClientID() {
    seed += 0x6d2b79f5;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return 1 + ((t ^ (t >>> 14)) >>> 1);
  }
  function replica(bytes?: Uint8Array) {
    const doc = new Y.Doc();
    doc.clientID = drawClientID();
    if (bytes) Y.applyUpdate(doc, bytes);
    onTestFinished(() => doc.destroy());
    return doc;
  }
  const serverClientID = drawClientID();
  const initial = replica();
  initial.transact(() => composeAndWriteRawBody(initial, text, 'file-watcher'));
  const { server, join } = await openOnServer(serverClientID, Y.encodeStateAsUpdate(initial));
  async function reopenDocument() {
    settlePendingFragmentForPublication(server);
    return (await openOnServer(drawClientID(), Y.encodeStateAsUpdate(server))).server;
  }
  async function reopen() {
    return (await reopenDocument()).getText('source').toString();
  }
  return { server, join, replica, reopen, reopenDocument };
}

export function markdownEditor(doc: Y.Doc) {
  const ytext = doc.getText('source');
  const read = () => new SourceText(ytext.toString(), 'markdown');
  const binding = { ytext, format: 'markdown' as const, source: read() };
  const history = new Y.UndoManager(ytext, {
    trackedOrigins: new Set([binding]),
    captureTimeout: Number.POSITIVE_INFINITY,
  });
  onTestFinished(() => history.destroy());
  const tracker = createSourceUndoFlipTracker({
    documentPath: 'a.md',
    ytext,
    undoManager: history,
  });
  tracker.setSourceModeActive(true);
  onTestFinished(() => tracker.destroy());
  let state = MarkdownState.create({ doc: binding.source.text });
  ytext.observe((event, { origin }) => {
    const before = binding.source;
    binding.source = read();
    if (origin === binding) return;
    const regions = regionsOf(before, binding.source, event.delta);
    state = state.update({ changes: markdownChanges(regions, before, binding.source) }).state;
  });
  return {
    history,
    get state() {
      return state;
    },
    update(spec: TransactionSpec) {
      const transaction = state.update(spec);
      state = transaction.state;
      if (transaction.docChanged)
        writeEditorChanges(
          binding as Parameters<typeof writeEditorChanges>[0],
          transaction.changes,
        );
    },
  };
}

export function pageEditor(doc: Y.Doc) {
  const fragment = doc.getXmlFragment('default');
  const editor = new Editor({
    element: null,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    extensions: [
      ...sharedExtensions,
      FormattingShortcuts,
      LinkEnd,
      BlockMover,
      SourceDirtyObserver,
      TableRowEnter,
      StepsEndAtRestore,
      PageHistory,
    ],
  });
  const page = initProseMirrorDoc(fragment, editor.schema);
  const binding: Plugin = ySyncPlugin(fragment, { mapping: page.mapping });
  const history = yUndoPlugin();
  const view = editor.view;
  Object.defineProperty(editor, 'view', { value: view });
  view.dispatch = editor.extensionManager.dispatchTransaction(view.dispatch);
  Object.assign(view, { dom: { ownerDocument: { getSelection: () => null } } });
  view.hasFocus = () => true;
  view.someProp = () => undefined;
  view.updateState(
    EditorState.create({
      doc: page.doc,
      plugins: [binding, history, ...editor.extensionManager.plugins],
    }),
  );
  yUndoPluginKey.getState(view.state).undoManager.captureTimeout = Number.POSITIVE_INFINITY;
  const historyPlugins = [PageHistory, StepsEndAtRestore].flatMap((extension) =>
    getExtensionField<() => Plugin[]>(extension, 'addProseMirrorPlugins', { editor })(),
  );
  for (const plugin of [binding, history, ...historyPlugins]) {
    const sync = plugin.spec.view?.(view);
    let previous = view.state;
    editor.on('transaction', () => {
      const before = previous;
      previous = view.state;
      sync?.update?.(view, before);
    });
    onTestFinished(() => sync?.destroy?.());
  }
  onTestFinished(() => editor.destroy());
  function endOf(word: string) {
    let end = 0;
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.textContent.includes(word))
        end = position + node.textContent.indexOf(word) + word.length;
    });
    if (!end) throw new Error(`No ${word} on page`);
    return end;
  }
  return { editor, endOf };
}
