import { Hocuspocus } from '@hocuspocus/server';
import { sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { EditorState, type Plugin } from '@tiptap/pm/state';
import { initProseMirrorDoc, ySyncPlugin, yUndoPlugin, yUndoPluginKey } from '@tiptap/y-tiptap';
import { assert, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from '../../../server/src/bridge-intake.ts';
import { mdManager, schema } from '../../../server/src/md-manager.ts';
import {
  createServerObserverExtension,
  readBridgeAttachment,
} from '../../../server/src/server-observer-extension.ts';
import { settlePendingFragmentForPublication } from '../../../server/src/server-observers.ts';

async function openOnServer(clientID: number, saved: Uint8Array) {
  const hocuspocus = new Hocuspocus({
    quiet: true,
    extensions: [
      {
        async onLoadDocument({ document }) {
          document.clientID = clientID;
          Y.applyUpdate(document, saved);
        },
      },
      createServerObserverExtension({ mdManager, schema }),
    ],
  });
  const connection = await hocuspocus.openDirectConnection('a.md');
  onTestFinished(() => connection.disconnect());
  const { document } = connection;
  assert(document && readBridgeAttachment(document) === 'attached');
  return document;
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
  const server = await openOnServer(serverClientID, Y.encodeStateAsUpdate(initial));
  async function reopen() {
    settlePendingFragmentForPublication(server);
    const saved = await openOnServer(drawClientID(), Y.encodeStateAsUpdate(server));
    return saved.getText('source').toString();
  }
  return { server, replica, reopen };
}

export function pageEditor(doc: Y.Doc) {
  const fragment = doc.getXmlFragment('default');
  const editor = new Editor({
    element: null,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    extensions: sharedExtensions,
  });
  const page = initProseMirrorDoc(fragment, editor.schema);
  const binding: Plugin = ySyncPlugin(fragment, { mapping: page.mapping });
  const history = yUndoPlugin();
  const view = editor.view;
  view.hasFocus = () => false;
  view.someProp = () => undefined;
  view.updateState(
    EditorState.create({
      doc: page.doc,
      plugins: [binding, history, ...editor.extensionManager.plugins],
    }),
  );
  yUndoPluginKey.getState(view.state).undoManager.captureTimeout = Number.POSITIVE_INFINITY;
  for (const plugin of [binding, history]) {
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
