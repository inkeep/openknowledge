import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { type ReactNode, Suspense, useEffect } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { DocumentBoundary } from '@/components/DocumentBoundary';
import { DocumentErrorBoundary } from '@/components/DocumentErrorBoundary';
import { useCollaborationSession } from '@/lib/collaboration-session-context';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { __resetCacheForTests, parkTiptapEditor, peekTiptap } from './editor-cache';
import {
  __resetMountPromiseCache,
  mountPromiseHasResolved,
  mountTiptapEditorPromise,
} from './mount-promise';
import type { ProviderPool } from './provider-pool';
import { __resetSyncPromiseCache, registerLocalCopy } from './sync-promise';

const FIRST_BRAIN = 'ws://localhost:1/collab';
const SECOND_BRAIN = 'ws://localhost:2/collab';
let collabUrl: string | null = FIRST_BRAIN;

vi.doMock('@/lib/use-collab-url', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/use-collab-url')>()),
  useCollabUrl: () => ({
    collabUrl,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

const { DocumentProvider, useDocumentContext, useDocumentTransition } = await import(
  './DocumentContext'
);

let pool: ProviderPool | null = null;

function PoolProbe() {
  const { providerPool } = useDocumentContext();
  useEffect(() => {
    pool = providerPool;
  }, [providerPool]);
  return null;
}

function openPool(): ProviderPool {
  if (pool === null) throw new Error('the document provider published no pool');
  return pool;
}

function inProvider(children: ReactNode) {
  return (
    <DocumentProvider>
      <PoolProbe />
      {children}
    </DocumentProvider>
  );
}

async function settle(): Promise<void> {
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  collabUrl = FIRST_BRAIN;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
});

afterEach(() => {
  cleanup();
  pool = null;
  __resetSyncPromiseCache();
  __resetCacheForTests();
  __resetMountPromiseCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.location.hash = '';
});

test('boards and mirrors opened after the connection address goes away and returns get a live session', async () => {
  const opened: string[] = [];
  function LiveBlock() {
    const session = useCollaborationSession();
    useEffect(() => {
      if (session === null) return;
      session.createProvider({ name: 'board' }).destroy();
      opened.push(session.id);
    }, [session]);
    return null;
  }
  const shown = () => inProvider(collabUrl === null ? null : <LiveBlock />);
  const view = renderWithI18n(shown());
  await waitFor(() => expect(opened).toHaveLength(1));

  collabUrl = null;
  view.rerender(shown());
  await settle();
  collabUrl = FIRST_BRAIN;
  view.rerender(shown());

  await waitFor(() => expect(opened).toHaveLength(2));
  expect(opened[1]).not.toBe(opened[0]);
});

test('an effect that opens the page already open settles instead of navigating forever', async () => {
  vi.spyOn(HocuspocusProviderWebsocket.prototype, 'connect').mockResolvedValue(undefined);
  const RUNS_OF_A_LOOP = 25;
  let runs = 0;
  let commits = 0;
  function OpensItsOwnPage() {
    const { openTargetTransition } = useDocumentTransition();
    const { poolEntries } = useDocumentContext();
    useEffect(() => {
      runs += 1;
      if (runs < RUNS_OF_A_LOOP)
        openTargetTransition({ kind: 'doc', target: 'Loop.md', documentPath: 'Loop.md' });
    }, [openTargetTransition]);
    useEffect(() => {
      commits += 1;
    });
    return <output data-testid="pooled">{poolEntries.length}</output>;
  }
  renderWithI18n(inProvider(<OpensItsOwnPage />));
  await waitFor(() => expect(screen.getByTestId('pooled').textContent).toBe('1'));
  for (let round = 0; round < 5; round += 1) await settle();
  const settled = { runs, commits };
  expect(settled.runs).toBeLessThan(RUNS_OF_A_LOOP / 2);

  await act(async () => {
    openPool().open('Loop.md');
    openPool().open('Loop.md');
  });
  for (let round = 0; round < 5; round += 1) await settle();

  expect({ runs, commits }).toEqual(settled);
});

test.each(['closing the window', 'switching brains'] as const)(
  '%s drops the editors, mounts and connection of the open brain, so the same page opens fresh',
  async (retirement) => {
    vi.spyOn(HocuspocusProviderWebsocket.prototype, 'connect').mockResolvedValue(undefined);
    const disconnected = vi.spyOn(HocuspocusProviderWebsocket.prototype, 'destroy');
    const documentPath = `owner-retirement-${crypto.randomUUID()}.md`;
    async function parkEditor() {
      let provider: HocuspocusProvider | undefined;
      await act(async () => {
        const entry = openPool().open(documentPath);
        if (entry?.kind !== 'active') throw new Error('the page did not open');
        provider = entry.provider;
      });
      if (provider === undefined) throw new Error('the page has no provider');
      const owner = provider;
      const dom = document.createElement('div');
      const destroy = vi.fn();
      const editor = {
        editorView: { dom, scrollDOM: dom },
        commands: { focus() {} },
        mount: (target: HTMLElement) => target.appendChild(dom),
        destroy,
        isDestroyed: false,
      } as unknown as Editor;
      const mount = mountTiptapEditorPromise({
        documentPath,
        mountId: crypto.randomUUID(),
        provider: owner,
        construct: () => ({
          editor,
          ydoc: owner.document,
          ytext: owner.document.getText('source'),
          provider: owner,
        }),
      });
      parkTiptapEditor(await mount);
      return { mount, provider, destroy };
    }
    let view = renderWithI18n(inProvider(null));
    await waitFor(() => expect(pool).not.toBeNull());
    const original = await parkEditor();
    expect(peekTiptap(documentPath)?.provider).toBe(original.provider);
    expect(mountPromiseHasResolved(documentPath)).toBe(true);
    expect(original.destroy).not.toHaveBeenCalled();
    expect(disconnected).not.toHaveBeenCalled();
    const retiredPool = pool;

    if (retirement === 'closing the window') {
      view.unmount();
    } else {
      collabUrl = SECOND_BRAIN;
      view.rerender(inProvider(null));
    }

    expect(peekTiptap(documentPath)).toBeUndefined();
    expect(mountPromiseHasResolved(documentPath)).toBe(false);
    expect(original.destroy).toHaveBeenCalledOnce();
    if (retirement === 'closing the window') view = renderWithI18n(inProvider(null));
    await waitFor(() => expect(pool).not.toBe(retiredPool));
    await waitFor(() => expect(disconnected).toHaveBeenCalledOnce());

    const replacement = await parkEditor();
    expect(replacement.mount).not.toBe(original.mount);
    expect(peekTiptap(documentPath)?.provider).toBe(replacement.provider);
    expect(replacement.provider).not.toBe(original.provider);
    view.unmount();
  },
);

test('a page refused as too large after it opened says so in place of its text, and shows the same unsent text once it syncs', async () => {
  const localPage = window.location.pathname;
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  onTestFinished(() => window.history.replaceState(null, '', localPage));
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const documentPath = 'late-page-size';
  const text = 'Saved copy plus an unsent edit';
  function OpenPage() {
    const { poolEntries } = useDocumentContext();
    const entry = poolEntries.find((item) => item.documentPath === documentPath);
    if (entry === undefined) return null;
    return (
      <DocumentErrorBoundary
        activePath={entry.documentPath}
        collaborationError={entry.collaborationError}
        onRecycle={() => {}}
      >
        <Suspense fallback={null}>
          <DocumentBoundary
            documentPath={entry.documentPath}
            provider={entry.provider}
            collaborationError={entry.collaborationError}
          >
            <p data-testid="page">{entry.provider.document.getText('source').toString()}</p>
          </DocumentBoundary>
        </Suspense>
      </DocumentErrorBoundary>
    );
  }
  renderWithI18n(inProvider(<OpenPage />));
  await waitFor(() => expect(pool).not.toBeNull());
  let provider: HocuspocusProvider | undefined;
  await act(async () => {
    provider = openPool().open(documentPath)?.provider;
    provider?.document.getText('source').insert(0, text);
    if (provider !== undefined) registerLocalCopy(documentPath, provider, Promise.resolve(true));
  });
  if (provider === undefined) throw new Error('the page did not open');
  const opened = provider;
  await waitFor(() => expect(screen.getByTestId('page').textContent).toBe(text));
  const unsent = opened.unsyncedChanges;
  expect(unsent).toBeGreaterThan(0);

  await act(async () => {
    opened.permissionDeniedHandler(COLLABORATION_REJECTION.documentOpenTooLarge);
  });

  expect(await screen.findByRole('heading', { name: 'Page too large to sync' })).toBeTruthy();
  expect(screen.queryByTestId('page')).toBeNull();
  expect(openPool().peek(documentPath)?.provider).toBe(opened);
  expect(opened.unsyncedChanges).toBe(unsent);

  await act(async () => {
    opened.synced = true;
  });

  await waitFor(() => expect(screen.getByTestId('page').textContent).toBe(text));
  expect(screen.queryByRole('heading', { name: 'Page too large to sync' })).toBeNull();
  expect(openPool().peek(documentPath)?.provider).toBe(opened);
});
