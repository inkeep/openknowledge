import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Editor } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { initializeBrainScope } from '@/lib/brain-scope';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { __resetCacheForTests, subscribePoolEviction } from './editor-cache';
import { __resetMountPromiseCache, mountTiptapEditorPromise } from './mount-promise';
import { ProviderPool } from './provider-pool.test-helper';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const clipboard = {
  attach: () => {},
  editorProps: {
    clipboardTextSerializer: () => '',
    clipboardSerializer: {},
    handlePaste: () => false,
    handleDrop: () => false,
    handleDOMEvents: { copy: () => false, cut: () => false },
  },
} as unknown as Parameters<typeof buildPatternDConstructorOptions>[0]['clipboard'];

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

afterEach(async () => {
  window.localStorage.clear();
  for (const { name } of await indexedDB.databases())
    if (name !== undefined)
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
      });
});

function poolWithEditorEviction(): ProviderPool {
  initializeBrainScope({ brainPath: '/acme/roadmap' });
  onTestFinished(() => initializeBrainScope({ brainPath: null }));
  const session = new CollaborationSession(
    'ws://127.0.0.1:1/collab',
    new CollaborationLifecycle(),
    { websocket: { WebSocketPolyfill: fakeCollabSockets().Socket } },
  );
  onTestFinished(() => session.dispose());
  const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', { session });
  onTestFinished(() => pool.dispose());
  const stopEviction = subscribePoolEviction(pool);
  onTestFinished(stopEviction);
  onTestFinished(() => {
    __resetMountPromiseCache();
    __resetCacheForTests();
  });
  return pool;
}

function openPage(pool: ProviderPool, documentPath: string, text: string): ActiveEntry {
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  const doc = entry.provider.document;
  doc.transact(() => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    doc.getXmlFragment('default').insert(0, [paragraph]);
  });
  return entry;
}

function requestEditor(provider: HocuspocusProvider, documentPath: string, mountId: string) {
  return mountTiptapEditorPromise({
    documentPath,
    mountId,
    provider,
    construct: () => ({
      editor: new Editor(buildPatternDConstructorOptions({ provider, clipboard, ctorStart: 0 })),
      ydoc: provider.document,
      ytext: provider.document.getText('source'),
      provider,
    }),
  });
}

test('a page opened at a name another page just left gets an editor bound to its own document, even when a render still holding the page that left asks for the name first', async () => {
  const pool = poolWithEditorEviction();
  const documentPath = `reused-${crypto.randomUUID()}`;
  const left = openPage(pool, documentPath, 'Written before');
  const before = await requestEditor(left.provider, documentPath, 'mount-left');
  expect(before.editor.state.doc.textContent).toBe('Written before');

  pool.close(documentPath, false);
  expect(pool.entries.has(documentPath)).toBe(false);
  void requestEditor(left.provider, documentPath, 'mount-left');

  const replacement = openPage(pool, documentPath, 'The page now at this name');
  const opened = await requestEditor(replacement.provider, documentPath, 'mount-replacement');

  expect(opened.editor.state.doc.textContent).toBe('The page now at this name');
  opened.editor.commands.insertContentAt(opened.editor.state.doc.content.size - 1, ' and more');
  expect(replacement.provider.document.getXmlFragment('default').toString()).toContain(
    'The page now at this name and more',
  );
});
