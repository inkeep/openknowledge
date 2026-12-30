import type { FrontmatterDocProvider } from '@inkeep/openknowledge-core/bridge';
import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetRenameSnapshotStore, storeRenameSnapshot } from '@/editor/editor-cache';
import type { ServerRestartRecoveryState } from '@/editor/provider-pool';
import { READING_PLACES_BASE } from '@/editor/reading-place';
import { forgetDocScrollState } from '@/editor/scroll-restore-coordination';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

window.__okPerfOverrides = { LARGE_DOC_CHAR_THRESHOLD: 4 };

interface FakePoolEntry {
  documentPath: string;
  provider: FrontmatterDocProvider & { configuration: { name: string } };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];
const suspendedDocs = new Set<string>();

const IDLE: ServerRestartRecoveryState = { kind: 'idle' };
let serverRestartRecovery: ServerRestartRecoveryState = IDLE;

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery }),
}));
vi.doMock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.doMock('@/hooks/use-conflicts', () => ({
  useDocConflict: () => null,
  useConflicts: () => ({
    conflicts: [],
    loading: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.doMock('@/editor/TiptapEditor', () => ({
  TiptapEditor: ({ provider }: { provider: FakePoolEntry['provider'] }) => (
    <div data-testid="tiptap-editor" data-page={provider.configuration.name} />
  ),
}));
vi.doMock('@/editor/SourceEditor', () => ({
  SourceEditor: ({ documentPath }: { documentPath: string }) => (
    <div data-testid="source-editor" data-page={documentPath} />
  ),
}));
vi.doMock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ documentPath, children }: { documentPath: string; children: ReactNode }) => {
    if (suspendedDocs.has(documentPath)) throw new Promise(() => {});
    return <div>{children}</div>;
  },
}));
vi.doMock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.doMock('./DiffViewBoundary', () => ({ DiffViewBoundary: () => <div /> }));
vi.doMock('./EditorSkeleton', () => ({ EditorSkeleton: () => <div data-testid="skeleton" /> }));
vi.doMock('./PageHeader', () => ({
  PageHeader: ({ provider }: { provider: FakePoolEntry['provider'] }) => (
    <div data-testid="page-header" data-page={provider.configuration.name} />
  ),
}));
vi.doMock('./PropertyPanel', () => ({ PropertyPanel: () => <div /> }));

const { EditorActivityPool } = await import('./EditorActivityPool');

function makeEntry(documentPath: string, lastAccessedAt: number): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, 'a body long enough to pass the threshold');
  return {
    documentPath,
    provider: { document, configuration: { name: documentPath }, on: vi.fn(), off: vi.fn() },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt,
  };
}

function Pool({ isSourceMode, activePath }: { isSourceMode: boolean; activePath: string }) {
  return (
    <EditorActivityPool activePath={activePath} isSourceMode={isSourceMode} onRecycle={() => {}} />
  );
}

describe('what each entry of the pool mounts', () => {
  beforeEach(() => {
    poolEntries.length = 0;
    poolEntries.push(makeEntry('doc-active', 2), makeEntry('doc-hidden', 1));
    suspendedDocs.clear();
    __resetRenameSnapshotStore();
  });

  afterEach(() => {
    cleanup();
    for (const entry of poolEntries) entry.provider.document.destroy();
    poolEntries.length = 0;
    suspendedDocs.clear();
    serverRestartRecovery = IDLE;
    __resetRenameSnapshotStore();
  });

  const pagesShowing = (testId: string) =>
    [...document.querySelectorAll(`[data-testid="${testId}"]`)]
      .map((part) => part.getAttribute('data-page') ?? '')
      .sort();

  test('switching to visual leaves a hidden large page without its visual editor until it is shown', () => {
    const { rerender } = render(<Pool isSourceMode activePath="doc-active" />);
    expect(pagesShowing('tiptap-editor')).toEqual([]);

    rerender(<Pool isSourceMode={false} activePath="doc-active" />);
    expect(pagesShowing('tiptap-editor')).toEqual(['doc-active']);

    rerender(<Pool isSourceMode={false} activePath="doc-hidden" />);
    expect(pagesShowing('tiptap-editor')).toEqual(['doc-active', 'doc-hidden']);
  });

  test('a page that cannot reconnect after a server restart offers Reload and Report a bug, and one still reconnecting offers neither', () => {
    serverRestartRecovery = {
      kind: 'recovering',
      phase: 'reconnecting',
      documentPaths: ['doc-active'],
      failedPaths: [],
      startedAt: 0,
    };
    const { rerender } = render(<Pool isSourceMode={false} activePath="doc-active" />);
    expect(screen.getByRole('heading')).toHaveTextContent('Reconnecting after server restart');
    expect(screen.queryByRole('button')).toBeNull();

    serverRestartRecovery = {
      kind: 'failed',
      reason: 'clear-data-timeout',
      documentPaths: ['doc-active'],
      failedPaths: ['doc-active'],
      startedAt: 0,
    };
    rerender(<Pool isSourceMode={false} activePath="doc-active" />);
    expect(screen.getByRole('alert')).toMatchTextContent("Couldn't reconnect after server restart");
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Reload',
      'Report a bug',
    ]);
  });

  test('switching to source leaves a hidden large page in its visual view until it is shown', async () => {
    const { rerender } = render(<Pool isSourceMode={false} activePath="doc-active" />);
    expect(pagesShowing('page-header')).toEqual(['doc-active', 'doc-hidden']);
    expect(pagesShowing('source-editor')).toEqual([]);

    rerender(<Pool isSourceMode activePath="doc-active" />);
    await waitFor(() => expect(pagesShowing('source-editor')).toEqual(['doc-active']));
    expect(pagesShowing('page-header')).toEqual(['doc-hidden']);

    rerender(<Pool isSourceMode activePath="doc-hidden" />);
    await waitFor(() =>
      expect(pagesShowing('source-editor')).toEqual(['doc-active', 'doc-hidden']),
    );
    expect(pagesShowing('page-header')).toEqual([]);
  });

  test('a renamed page waiting for its editor shows its copied content at the place it was left, and a page without a copy shows the skeleton', () => {
    suspendedDocs.add('doc-active').add('doc-hidden');
    storeRenameSnapshot('doc-active', {
      html: '<div style="height: 3000px">the copied page</div>',
      scrollTop: 500,
      selection: null,
    });

    render(
      <div style={{ height: 300 }}>
        <EditorActivityPool
          activePath="doc-active"
          visiblePaths={new Set(['doc-active', 'doc-hidden'])}
          isSourceMode={false}
          onRecycle={() => {}}
        />
      </div>,
    );

    expect(screen.getAllByTestId('skeleton')).toHaveLength(1);
    const copy = screen.getByText('the copied page');
    const scroller = copy.closest('[data-testid="editor-scroll-container"]');
    expect(scroller?.scrollTop).toBe(500);
    expect(scroller?.contains(screen.getByTestId('skeleton'))).toBe(false);
  });

  test.each([
    { left: 'closed', closes: true },
    { left: 'left for another page', closes: false },
  ])(
    'a page $left right after a scroll is remembered where it was scrolled to',
    async ({ closes }) => {
      localStorage.clear();
      setBrowserBrainId('b2058f9d-ef68-4ce4-88f1-02eab6d09ae4');
      const host = document.createElement('div');
      const parkingHost = document.createElement('div');
      host.style.height = '300px';
      const tallText = document.createElement('style');
      tallText.textContent = '[data-testid="tiptap-editor"] { height: 3000px }';
      document.body.append(host, parkingHost, tallText);
      onTestFinished(() => {
        host.remove();
        parkingHost.remove();
        tallText.remove();
        forgetDocScrollState('doc-active');
        setBrowserBrainId(null);
        localStorage.clear();
      });
      poolEntries[0]?.provider.document
        .getMap(LIFECYCLE_ROOT)
        .set(LINEAGE_DOC_ID_KEY, 'the-long-page');
      const showing = (activePath: string) => (
        <EditorActivityPool
          activePath={activePath}
          activityHosts={new Map([[activePath, host]])}
          parkingHost={parkingHost}
          isSourceMode={false}
          onRecycle={() => {}}
        />
      );
      const { rerender, unmount } = render(showing('doc-active'));
      const scroller = within(host).getByTestId('editor-scroll-container');
      const scrolled = new Promise<void>((resolve) =>
        scroller.addEventListener('scroll', () => requestAnimationFrame(() => resolve()), {
          once: true,
        }),
      );
      scroller.scrollTop = 1000;
      await scrolled;
      const fraction = scroller.scrollTop / (scroller.scrollHeight - scroller.clientHeight);
      expect(fraction).toBeGreaterThan(0);

      if (closes) unmount();
      else rerender(showing('doc-hidden'));

      const kept = Object.entries({ ...localStorage })
        .filter(([name]) => name.includes(READING_PLACES_BASE))
        .flatMap(([, places]) => JSON.parse(places));
      expect(kept).toEqual([expect.objectContaining({ documentId: 'the-long-page', fraction })]);
    },
  );

  test('in the Markdown view a renamed page waiting for its editor shows the skeleton, not the copy of its visual view', () => {
    suspendedDocs.add('doc-active').add('doc-hidden');
    storeRenameSnapshot('doc-active', {
      html: '<p>the copied visual view</p>',
      scrollTop: 0,
      selection: null,
    });

    render(<Pool isSourceMode activePath="doc-active" />);

    expect(screen.getAllByTestId('skeleton')).toHaveLength(2);
    expect(screen.queryByText('the copied visual view')).toBeNull();
  });

  test.each([
    { view: 'visual', isSourceMode: false, html: '<p>What the page showed</p>' },
    { view: 'visual', isSourceMode: false, html: null },
    { view: 'Markdown', isSourceMode: true, html: '<p>What the page showed</p>' },
  ])(
    'in the $view view renamed pages announce that they load, and only the focused one warns of lost typing (picture: $html)',
    ({ isSourceMode, html }) => {
      for (const entry of poolEntries) {
        suspendedDocs.add(entry.documentPath);
        storeRenameSnapshot(entry.documentPath, {
          html,
          scrollTop: 0,
          selection: null,
        });
      }
      const warning = vi.spyOn(toast, 'show');
      try {
        const { rerender } = render(
          <EditorActivityPool
            activePath="doc-active"
            focusedPath="doc-active"
            visiblePaths={new Set(['doc-active', 'doc-hidden'])}
            isSourceMode={isSourceMode}
            onRecycle={() => {}}
          />,
        );
        expect(
          screen.getAllByText('Loading document', { selector: '[role="status"]' }),
        ).toHaveLength(2);
        fireEvent.keyDown(document.body, { key: 'x' });
        expect(warning.mock.calls.filter(([notice]) => notice.tone === 'warning')).toHaveLength(1);
        rerender(
          <EditorActivityPool
            activePath="doc-active"
            focusedPath="doc-hidden"
            visiblePaths={new Set(['doc-active', 'doc-hidden'])}
            isSourceMode={isSourceMode}
            onRecycle={() => {}}
          />,
        );
        fireEvent.keyDown(document.body, { key: 'y' });
        expect(warning.mock.calls.filter(([notice]) => notice.tone === 'warning')).toHaveLength(2);
      } finally {
        warning.mockRestore();
        toast.clearAll();
      }
    },
  );

  test('renders document toolbar chrome in every visible split-pane host', () => {
    poolEntries.push(makeEntry('doc-third', 0));
    const activityHosts = new Map(
      poolEntries.map(({ documentPath }) => [documentPath, document.createElement('div')]),
    );

    render(
      <EditorActivityPool
        activePath="doc-active"
        visiblePaths={new Set(['doc-active', 'doc-hidden', 'doc-third'])}
        activityHosts={activityHosts}
        isSourceMode={false}
        onRecycle={() => {}}
        renderToolbar={(documentPath) => <div data-testid={`toolbar-${documentPath}`} />}
      />,
    );

    for (const [documentPath, host] of activityHosts) {
      expect(host.querySelector(`[data-testid="toolbar-${documentPath}"]`)).not.toBeNull();
    }
  });
});

expectPageListDoublesToConform('usePageList');
