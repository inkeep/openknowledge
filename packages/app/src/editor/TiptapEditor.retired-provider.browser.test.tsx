import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { PageListProvider } from '@/components/PageListContext';
import { initializeBrainScope } from '@/lib/brain-scope';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { __resetCacheForTests, subscribePoolEviction } from './editor-cache';
import { __resetMountPromiseCache } from './mount-promise';
import { ProviderPool } from './provider-pool.test-helper';
import { TiptapEditor } from './TiptapEditor';

type DocumentContext = ReturnType<typeof import('./DocumentContext').useDocumentContext>;

vi.mock('./DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./DocumentContext')>()),
  useDocumentContext: () =>
    ({
      principal: null,
      activeProvider: null,
      activePath: null,
      recycleDocument: () => {},
      openTarget: () => {},
      systemProvider: null,
    }) satisfies Pick<
      DocumentContext,
      | 'principal'
      | 'activeProvider'
      | 'activePath'
      | 'recycleDocument'
      | 'openTarget'
      | 'systemProvider'
    >,
}));

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

const OPENING = 'Opening the page';

afterEach(async () => {
  cleanup();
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

function portal(): HTMLElement {
  const target = document.createElement('div');
  document.body.append(target);
  onTestFinished(() => target.remove());
  return target;
}

function PageAtName({
  pageKey,
  provider,
  placeholder,
  portalTarget,
}: {
  pageKey: string;
  provider: HocuspocusProvider;
  placeholder: string;
  portalTarget: HTMLElement;
}) {
  return (
    <PageListProvider enabled={false}>
      <Suspense fallback={<p>{OPENING}</p>}>
        <TiptapEditor
          key={pageKey}
          provider={provider}
          placeholder={placeholder}
          isSourceMode={false}
          portalTarget={portalTarget}
        />
      </Suspense>
    </PageListProvider>
  );
}

test('an editor that renders again for a page the pool has closed waits for the page at that name instead of showing the closed one', async () => {
  const pool = poolWithEditorEviction();
  const portalTarget = portal();
  const documentPath = `reused-${crypto.randomUUID()}`;
  const left = openPage(pool, documentPath, 'Written before');

  let view!: ReturnType<typeof renderWithI18n>;
  await act(async () => {
    view = renderWithI18n(
      <PageAtName
        pageKey="left"
        provider={left.provider}
        placeholder="Start writing"
        portalTarget={portalTarget}
      />,
    );
  });
  await expect.element(page.getByText('Written before')).toBeVisible();
  await expect.element(page.getByText(OPENING)).not.toBeInTheDocument();

  pool.close(documentPath, false);
  expect(pool.entries.has(documentPath)).toBe(false);

  await act(async () => {
    view.rerender(
      <PageAtName
        pageKey="left"
        provider={left.provider}
        placeholder="Keep writing"
        portalTarget={portalTarget}
      />,
    );
  });
  await expect.element(page.getByText(OPENING)).toBeVisible();

  const replacement = openPage(pool, documentPath, 'The page now at this name');
  await act(async () => {
    view.rerender(
      <PageAtName
        pageKey="replacement"
        provider={replacement.provider}
        placeholder="Keep writing"
        portalTarget={portalTarget}
      />,
    );
  });
  await expect.element(page.getByText('The page now at this name')).toBeVisible();
  await expect.element(page.getByText(OPENING)).not.toBeInTheDocument();
});
