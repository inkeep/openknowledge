import type { FrontmatterDocProvider } from '@inkeep/openknowledge-core/bridge';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetRenameSnapshotStore, storeRenameSnapshot } from '@/editor/editor-cache';
import type { ServerRestartRecoveryState } from '@/editor/provider-pool';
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
    { view: 'visual', isSourceMode: false },
    { view: 'Markdown', isSourceMode: true },
  ])(
    'in the $view view renamed pages announce that they load, and only the focused one warns of lost typing',
    ({ isSourceMode }) => {
      for (const entry of poolEntries) {
        suspendedDocs.add(entry.documentPath);
        storeRenameSnapshot(entry.documentPath, {
          html: `<p>${entry.documentPath}</p>`,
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
