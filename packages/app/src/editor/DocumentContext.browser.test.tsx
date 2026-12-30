import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import * as Y from 'yjs';
import { registerCommentDraftFlush } from '@/comments/comment-draft-lifecycle';
import { loadOmnibarRecents } from '@/components/command-palette-recents';
import { trackTrash } from '@/components/file-tree-pending-removals';
import { docNavigationTarget } from '@/components/navigation-targets';
import { PageListProvider } from '@/components/PageListContext';
import { TextWidget } from '@/components/PropertyWidgets';
import { SidebarProvider } from '@/components/ui/base-sidebar';
import { BaseToaster } from '@/components/ui/base-toast';
import { noticeTitlesUntilNow } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { pushRoute } from '@/lib/app-route';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { hashFromAssetPath, hashFromFolderPath, hashFromThreadId } from '@/lib/doc-hash';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  consumeHashNavigationSuppression,
  recordAppShellCrashTrip,
  resetTabSessionRestoreSuppression,
} from '@/lib/tab-session-restore-suppression';
import { toast } from '@/lib/toast';
import { useWithholdEditorMenu } from '@/lib/view-menu-state-store';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import { trackDiagramCanvas } from './components/focused-diagram-edit';
import {
  assetTabId,
  docTabId,
  folderTabId,
  listedTabItems,
  skillFileTabId,
  tabItemKey,
} from './editor-tabs';
import {
  requestPreviewTabPromotion,
  requestPreviewTabPromotionForTab,
} from './preview-tab-promotion';
import {
  forgetDocScrollState,
  getDocScrollState,
  rememberDocScrollState,
} from './scroll-restore-coordination';

let mockCollabUrl: string | null = null;

const shownBrain = vi.hoisted(() => ({
  scope: {
    per: 'brain',
    brain: { host: 'device', brainId: '11111111-2222-4333-8444-555555555555' },
  },
}));

vi.mock('@/lib/storage-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/storage-scope')>()),
  brainStorageScope: () => shownBrain.scope,
}));

const TAB_SESSION_NAME = 'ok@local/11111111-2222-4333-8444-555555555555:editor-tabs-v3';

vi.doMock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: mockCollabUrl,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

const mockSkillsStatus: 'idle' | 'loading' | 'ready' = 'idle';

vi.doMock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: mockSkillsStatus, data: [] }),
}));

setBrainRuntime(false);

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { EditorWorkspace } = await import('@/components/EditorWorkspace');
const { documentIndexOf } = await import('./document-index');
const {
  __resetPageListCacheForTests,
  beginPageListRefresh,
  endPageListRefresh,
  schedulePageListRefresh,
  setPageListCache,
} = await import('./page-list-cache');
const { __resetNoteWindowDeletedForTests, getNoteWindowDeletedDoc } = await import(
  '@/lib/note-window-deleted-store'
);
const { beginSkillRelocation, endSkillRelocation } = await import('@/lib/documents-events');
const { subscribeToReturn } = await import('@/lib/return-refresh');
const { openPageOnScreen } = await import('@/test-utils/page-on-screen.test-helper');
const { __resetCacheForTests, __resetRenameSnapshotStore, mountTiptapEditor, peekRenameSnapshot } =
  await import('./editor-cache');
const {
  beginCreatedFileFocus,
  beginExplicitRenameFocus,
  clearRenameFocusIdentity,
  getRenameFocusTarget,
} = await import('./rename-focus-intent');
const { isPageTakingTyping } = await import('./page-taking-typing');
const { MAX_POOL } = await import('./provider-pool');
const { StoredCopyChangedError } = await import('./client-persistence');

function listDocuments(documents: readonly string[]): void {
  const paths = new Set(documents.map(storedDocumentPath));
  setPageListCache({
    pages: paths,
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(paths, true),
  });
  onTestFinished(__resetPageListCacheForTests);
}

const PINNED_TAB_ID = docTabId('Pinned.md');
const OTHER_TAB_ID = docTabId('Other.md');
const THIRD_TAB_ID = docTabId('Third.md');
const LICENSE_TAB_ID = assetTabId('LICENSE');
let originalFetch = globalThis.fetch;
beforeEach(() => {
  toast.clearAll();
  __resetPageListCacheForTests();
  serveLocalBrainBootstrap();
  originalFetch = globalThis.fetch;
});

function persistedTabSession(
  openTabs: string[],
  pinnedTabIds: string[],
  activeTabId: string | null,
  updatedAt: string | null,
) {
  return {
    updatedAt,
    panes: [
      {
        id: 'pane-main',
        openTabs,
        pinnedTabIds,
        activeTabId,
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  };
}

function seedTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [PINNED_TAB_ID],
        PINNED_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedActiveOtherTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedThreeTabSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID, THIRD_TAB_ID],
        [],
        PINNED_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedPaneWorkspaceSession({ rightPinned = [] }: { rightPinned?: string[] } = {}) {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify({
      panes: [
        {
          id: 'pane-left',
          openTabs: [PINNED_TAB_ID, OTHER_TAB_ID],
          pinnedTabIds: [PINNED_TAB_ID],
          activeTabId: PINNED_TAB_ID,
          size: 50,
        },
        {
          id: 'pane-right',
          openTabs: [THIRD_TAB_ID],
          pinnedTabIds: rightPinned,
          activeTabId: THIRD_TAB_ID,
          size: 50,
        },
      ],
      focusedPaneId: 'pane-right',
      updatedAt: new Date('2026-07-23T00:00:00.000Z').toISOString(),
    }),
  );
}

type MenuActionLike = 'close-active-tab-or-window' | 'new-doc';

const CLOSE_WINDOW = { kind: 'role', role: 'close' };

interface EditorBridgeStub {
  bridge: OkDesktopBridge;
  dispatched: Mock<OkDesktopBridge['menu']['dispatch']>;
  fire(action: MenuActionLike): void;
}

function makeEditorBridgeStub(
  sessionState = persistedTabSession([], [], null, null),
): EditorBridgeStub {
  window.localStorage.setItem(TAB_SESSION_NAME, JSON.stringify(sessionState));
  const dispatched = vi.fn<OkDesktopBridge['menu']['dispatch']>(async () => undefined);
  const bridge = {
    menu: { dispatch: dispatched },
    config: {
      mode: 'editor',
      collabUrl: '',
      apiOrigin: '',
      projectPath: '',
      projectName: 'Test Project',
    },
    onMenuAction: () => () => {},
  } as unknown as OkDesktopBridge;

  return {
    bridge,
    dispatched,
    fire: (action) => {
      act(() => emitLocalMenuAction(action));
    },
  };
}

function Harness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="pinned-tabs">{ctx.pinnedTabIds.join('|')}</span>
      <button type="button" onClick={() => ctx.closeTabs([PINNED_TAB_ID])}>
        Close pinned
      </button>
      <button type="button" onClick={() => ctx.closeTabs([PINNED_TAB_ID], { force: true })}>
        Force close pinned
      </button>
    </>
  );
}

function CloseActiveHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="new-tabs">{ctx.newTabIds.join('|')}</span>
      <span data-testid="active-new-tab">{ctx.activeNewTabId ?? ''}</span>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <button type="button" onClick={() => ctx.openNewTab()}>
        Open new
      </button>
      <button type="button" onClick={() => ctx.openDocument('Other.md')}>
        Open other
      </button>
      <button type="button" onClick={() => ctx.closeTab(OTHER_TAB_ID)}>
        Close other
      </button>
      <button type="button" onClick={() => ctx.closeTab(THIRD_TAB_ID)}>
        Close third
      </button>
      <button type="button" onClick={() => emitLocalMenuAction('close-active-tab-or-window')}>
        Close active
      </button>
      <button type="button" onClick={() => ctx.reopenClosedTab()}>
        Reopen closed
      </button>
    </>
  );
}

function HiddenEditorRevealHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <button
        type="button"
        onClick={() =>
          ctx.openTargetTransition({ kind: 'skills', target: 'skills' }, { deliberate: false })
        }
      >
        Sync skills
      </button>
      <button type="button" onClick={() => ctx.clearTarget()}>
        Clear target
      </button>
      <button type="button" onClick={() => ctx.openBlobRunner()}>
        Blob run
      </button>
    </>
  );
}

function BridgeHiddenEditorRevealHarness({ bridge }: { bridge: OkDesktopBridge }) {
  useLayoutEffect(() => {
    window.okDesktop = bridge;
    return () => {
      delete window.okDesktop;
    };
  }, [bridge]);
  return <HiddenEditorRevealHarness />;
}

function hideEditorAndRecordRequests(): PaneVisibilityRequest[] {
  const requests: PaneVisibilityRequest[] = [];
  paneVisibilityStore.subscribeRequests((request) => requests.push(request));
  paneVisibilityStore.publish({
    editor: { open: false, onScreen: false },
    agents: null,
    terminal: null,
  });
  return requests;
}

function EditorMenuHold() {
  useWithholdEditorMenu(true);
  return null;
}

function BridgeCloseActiveHarness({ bridge }: { bridge: OkDesktopBridge }) {
  useLayoutEffect(() => {
    window.okDesktop = bridge;
    return () => {
      delete window.okDesktop;
    };
  }, [bridge]);
  return <CloseActiveHarness />;
}

function PaneWorkspaceHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="pane-count">{ctx.panes.length}</span>
      <span data-testid="focused-pane">{ctx.focusedPaneId}</span>
      <span data-testid="active-pane-tab">{ctx.activeTabId ?? ''}</span>
      <span data-testid="pane-tabs">
        {ctx.panes.map((pane) => `${pane.id}:${pane.openTabs.join(',')}`).join('|')}
      </span>
      <span data-testid="pane-visible-tabs">
        {ctx.panes
          .map((pane) => `${pane.id}:${(ctx.visibleTabIdsByPane.get(pane.id) ?? []).join(',')}`)
          .join('|')}
      </span>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <button type="button" onClick={() => ctx.focusPane('pane-left')}>
        Focus left
      </button>
      <button type="button" onClick={() => ctx.activateTabInPane('pane-left', OTHER_TAB_ID)}>
        Activate other in left
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: 'Third.md', documentPath: 'Third.md' },
            { disposition: 'permanent', consumeActiveNewTab: true },
          )
        }
      >
        Open existing third
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget({ kind: 'doc', target: 'Fourth.md', documentPath: 'Fourth.md' })
        }
      >
        Open fourth
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: 'Fourth.md', documentPath: 'Fourth.md' },
            { disposition: 'preview' },
          )
        }
      >
        Preview fourth
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'doc', target: 'Fifth.md', documentPath: 'Fifth.md' },
            { disposition: 'preview' },
          )
        }
      >
        Preview fifth
      </button>
      <button type="button" onClick={() => ctx.splitTab(OTHER_TAB_ID, 'pane-left', 'right')}>
        Split other
      </button>
      <button type="button" onClick={() => ctx.closeTabInPane('pane-left', OTHER_TAB_ID)}>
        Close other in left
      </button>
      <button type="button" onClick={() => ctx.openNewTabInPane('pane-left')}>
        Open blank in left
      </button>
      <button
        type="button"
        onClick={() => {
          const newTabId = ctx.panes.find((pane) => pane.id === 'pane-left')?.newTabIds[0];
          if (!newTabId) return;
          ctx.reorderTabsInPane('pane-left', [PINNED_TAB_ID, newTabId, OTHER_TAB_ID], newTabId);
        }}
      >
        Interleave blank in left
      </button>
      <button type="button" onClick={() => ctx.moveTabToPane(THIRD_TAB_ID, 'pane-left', 2)}>
        Move third into visible slot
      </button>
      <button type="button" onClick={() => ctx.reopenClosedTab()}>
        Reopen pane tab
      </button>
    </>
  );
}

function ProviderHarness({ children }: { children: ReactNode }) {
  return <DocumentProvider>{children}</DocumentProvider>;
}

function PageHeldAcrossMounts({
  mount,
  children,
}: {
  mount: HTMLElement | null | undefined;
  children: ReactNode;
}) {
  const [host] = useState(() => document.createElement('div'));
  useLayoutEffect(() => {
    mount?.append(host);
    return () => host.remove();
  }, [host, mount]);
  return createPortal(children, host);
}

function PreviewEditHarness() {
  const ctx = useDocumentContext();
  const openPreview = (documentPath: string) =>
    ctx.openTarget(
      { kind: 'doc', target: documentPath, documentPath },
      { disposition: 'preview', consumeActiveNewTab: false },
    );
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="pool-docs">
        {ctx.poolEntries
          .map((entry) => entry.documentPath)
          .sort()
          .join('|')}
      </span>
      <span data-testid="preview-tab">
        {ctx.workspace.panes.map((pane) => pane.previewTabId ?? '').join('|')}
      </span>
      <span data-testid="session-loaded">{String(ctx.tabSessionLoaded)}</span>
      <button type="button" onClick={() => openPreview('First.md')}>
        Preview first
      </button>
      <button type="button" onClick={() => openPreview('Second.md')}>
        Preview second
      </button>
      <button
        type="button"
        onClick={() =>
          ctx.openTarget(
            { kind: 'asset', target: 'LICENSE', assetPath: 'LICENSE', mediaKind: null },
            { disposition: 'preview', consumeActiveNewTab: false },
          )
        }
      >
        Preview asset
      </button>
    </>
  );
}

describe('DocumentContext preview-tab promotion on user edit', () => {
  afterEach(() => {
    cleanup();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  async function renderSettled() {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify(
        persistedTabSession([], [], null, new Date('2026-05-13T00:00:00.000Z').toISOString()),
      ),
    );
    render(<PreviewEditHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    return userEvent.setup();
  }

  test('an edit promotes the preview tab, so the next sidebar click opens beside it', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    act(() => {
      requestPreviewTabPromotion('Another.md');
    });
    expect(screen.getByTestId('preview-tab').textContent).toBe(docTabId('First.md'));

    act(() => {
      requestPreviewTabPromotion('First.md');
    });
    expect(screen.getByTestId('preview-tab').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Preview second' }));
    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${docTabId('First.md')}|${docTabId('Second.md')}`,
    );
  });

  test.each([
    { host: 'a cloud', path: '/projects/preview-release/', loaded: 'Second.md' },
    { host: 'a local', path: '/', loaded: 'First.md|Second.md' },
  ])(
    'in $host brain, opening another preview replaces an unedited one and leaves $loaded loaded',
    async ({ path, loaded }) => {
      window.history.replaceState(null, '', path);
      onTestFinished(() => window.history.replaceState(null, '', '/'));
      const user = await renderSettled();

      await user.click(screen.getByRole('button', { name: 'Preview first' }));
      expect(screen.getByTestId('pool-docs').textContent).toBe('First.md');
      await user.click(screen.getByRole('button', { name: 'Preview second' }));

      expect(screen.getByTestId('open-tabs').textContent).toBe(docTabId('Second.md'));
      expect(screen.getByTestId('pool-docs').textContent).toBe(loaded);
    },
  );

  test('a non-document preview tab promotes too, via its tab id', async () => {
    const user = await renderSettled();

    await user.click(screen.getByRole('button', { name: 'Preview asset' }));
    expect(screen.getByTestId('preview-tab').textContent).toBe(LICENSE_TAB_ID);

    act(() => {
      requestPreviewTabPromotionForTab(LICENSE_TAB_ID);
    });
    expect(screen.getByTestId('preview-tab').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Preview first' }));
    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${LICENSE_TAB_ID}|${docTabId('First.md')}`,
    );
  });
});

describe('DocumentContext tab close force contract', () => {
  let closeWindow: EditorBridgeStub['dispatched'];
  beforeEach(() => {
    const { bridge, dispatched } = makeEditorBridgeStub();
    window.okDesktop = bridge;
    closeWindow = dispatched;
  });
  afterEach(() => {
    __resetPaneVisibilityStoreForTests();
    mockCollabUrl = null;
    cleanup();
    delete window.okDesktop;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('closeTabs skips pinned tabs unless force is explicitly set', async () => {
    seedTabSession();
    render(<Harness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(PINNED_TAB_ID);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close pinned' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe(PINNED_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Force close pinned' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(OTHER_TAB_ID);
    expect(screen.getByTestId('pinned-tabs').textContent).toBe('');
  });

  test('closing a tab waits for unfinished comment persistence before unmounting it', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });
    let finish!: () => void;
    const unregister = registerCommentDraftFlush(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finish = resolve;
      return promise;
    });
    try {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Close active' }));
      expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
      await act(async () => {
        finish();
      });
      expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);
    } finally {
      unregister();
    }
  });

  test('failed comment persistence can block a tab close', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });
    const unregister = registerCommentDraftFlush(async () => {
      throw new Error('quota');
    });
    try {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Close active' }));
      const asked = await waitFor(() => {
        const [request] = currentLeaveRequests();
        if (request === undefined) throw new Error('no leave request');
        return request;
      });
      expect(asked.title).toBe("Couldn't save your unfinished comment");
      expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);

      await act(async () => {
        asked.stay.run();
      });

      expect(currentLeaveRequests()).toEqual([]);
      expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    } finally {
      unregister();
      resetLeaveRequestsForTests();
    }
  });

  test('reopenClosedTab restores the most recently closed tab and activates it', async () => {
    seedActiveOtherTabSession();
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    expect(screen.getByTestId('active-tab').textContent).toBe(PINNED_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Reopen closed' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
  });

  test('reopenClosedTab skips already-open entries and continues to the next closed tab', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedThreeTabSession();
    listDocuments([OTHER_TAB_ID]);
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close third' }));
    await user.click(screen.getByRole('button', { name: 'Close other' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Open other' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID);
    expect(window.location.hash).toBe('#/Other.md');

    await user.click(screen.getByRole('button', { name: 'Reopen closed' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${PINNED_TAB_ID}|${OTHER_TAB_ID}|${THIRD_TAB_ID}`,
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(THIRD_TAB_ID);
  });

  test('Close Tab closes a blank tab, and Reopen Closed Tab does not bring a blank one back', async () => {
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open new' }));

    expect(screen.getByTestId('new-tabs').textContent).toBe('new-tab:1');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('new-tab:1');

    await user.click(screen.getByRole('button', { name: 'Close active' }));

    expect(closeWindow).not.toHaveBeenCalled();
    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Reopen closed' }));
    expect(screen.getByTestId('new-tabs').textContent).toBe('');
  });

  test('Close Tab in a pane of only pinned tabs closes the tab of another pane', async () => {
    seedPaneWorkspaceSession({ rightPinned: [THIRD_TAB_ID] });
    render(<CloseActiveHarness />, { wrapper: ProviderHarness });
    expect(screen.getByTestId('active-tab').textContent).toBe(THIRD_TAB_ID);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Close active' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${THIRD_TAB_ID}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(THIRD_TAB_ID);
  });

  test('with the editor hidden, Close Tab asks it to show first', async () => {
    seedActiveOtherTabSession();
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(<BridgeCloseActiveHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));
    const requests = hideEditorAndRecordRequests();

    stub.fire('close-active-tab-or-window');

    expect(requests).toEqual([{ pane: 'editor', open: true }]);
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
  });

  async function openBesidePropertyAndQuestion(pinned: string[], shown: string) {
    seedActiveOtherTabSession();
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID, THIRD_TAB_ID],
        pinned,
        shown,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    const openTabs = () => screen.getByTestId('open-tabs').textContent?.split('|') ?? [];
    const saved: unknown[] = [];
    renderWithI18n(
      <ProviderHarness>
        <BridgeCloseActiveHarness bridge={stub.bridge} />
        <fieldset data-property-place='["owner"]'>
          <TextWidget
            keyName="owner"
            value="Rita"
            onCommit={(text) => {
              saved.push([text, openTabs()]);
            }}
          />
        </fieldset>
        <textarea aria-label="Question" />
      </ProviderHarness>,
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('active-tab').textContent).toBe(shown);
    return { closeTab: () => stub.fire('close-active-tab-or-window'), openTabs, saved };
  }

  test('Close Tab saves a property that is being typed, and leaves a question its cursor', async () => {
    const { closeTab, openTabs, saved } = await openBesidePropertyAndQuestion([], OTHER_TAB_ID);
    const user = userEvent.setup();
    await user.type(screen.getByDisplayValue('Rita'), ' Moss');
    expect(saved).toEqual([]);

    closeTab();

    expect(saved).toEqual([['Rita Moss', [PINNED_TAB_ID, OTHER_TAB_ID, THIRD_TAB_ID]]]);
    expect(openTabs()).toEqual([PINNED_TAB_ID, THIRD_TAB_ID]);

    const question = screen.getByRole('textbox', { name: 'Question' });
    await user.type(question, 'Who owns');
    closeTab();
    expect(openTabs()).toHaveLength(1);
    expect(question).toHaveFocus();
  });

  test('Close Tab on a pinned page closes another tab and leaves its property the cursor', async () => {
    const { closeTab, openTabs, saved } = await openBesidePropertyAndQuestion(
      [PINNED_TAB_ID],
      PINNED_TAB_ID,
    );
    const owner = screen.getByDisplayValue('Rita');
    await userEvent.setup().type(owner, ' Moss');

    closeTab();

    expect(openTabs()).toHaveLength(2);
    expect(owner).toHaveFocus();
    expect(saved).toEqual([]);
  });

  test('Close Tab on a pinned page that closes the pane beside it leaves its property the cursor', async () => {
    const pane = (id: string, activeTabId: string, pinnedTabIds: string[]) => {
      return { id, openTabs: [activeTabId], pinnedTabIds, activeTabId, size: 50 };
    };
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify({
        panes: [
          pane('pane-left', PINNED_TAB_ID, [PINNED_TAB_ID]),
          pane('pane-right', THIRD_TAB_ID, []),
        ],
        focusedPaneId: 'pane-left',
        updatedAt: new Date('2026-07-23T00:00:00.000Z').toISOString(),
      }),
    );
    renderWithI18n(
      <ProviderHarness>
        <TooltipProvider>
          <SidebarProvider>
            <PageListProvider enabled={false}>
              <ConflictsProvider enabled={false}>
                <EditorWorkspace
                  renderHeader={() => null}
                  renderPane={({ activityMount }) => activityMount}
                  renderActivityPool={({ activityHosts, parkingHost }) => (
                    <PageHeldAcrossMounts mount={activityHosts.get('Pinned.md') ?? parkingHost}>
                      <fieldset data-property-place='["owner"]'>
                        <TextWidget keyName="owner" value="Rita" onCommit={() => {}} />
                      </fieldset>
                    </PageHeldAcrossMounts>
                  )}
                />
              </ConflictsProvider>
            </PageListProvider>
          </SidebarProvider>
        </TooltipProvider>
      </ProviderHarness>,
    );
    await waitFor(() => expect(screen.getAllByRole('region')).toHaveLength(2));
    const owner = screen.getByDisplayValue<HTMLTextAreaElement>('Rita');
    await userEvent.setup().type(owner, ' Moss');
    owner.setSelectionRange(4, 4);

    act(() => emitLocalMenuAction('close-active-tab-or-window'));

    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(owner).toHaveFocus();
    expect(owner.value).toBe('Rita Moss');
    expect(owner.selectionStart).toBe(4);
  });

  test('a non-deliberate skills sync leaves a hidden editor hidden, while Blob Run shows it', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    render(<HiddenEditorRevealHarness />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));
    const requests = hideEditorAndRecordRequests();

    act(() => screen.getByRole('button', { name: 'Sync skills' }).click());
    expect(requests).toEqual([]);

    act(() => screen.getByRole('button', { name: 'Blob run' }).click());
    expect(requests).toEqual([{ pane: 'editor', open: true }]);
  });

  test('clearing the target over restored tabs leaves a hidden editor hidden', async () => {
    seedActiveOtherTabSession();
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(<BridgeHiddenEditorRevealHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    const requests = hideEditorAndRecordRequests();

    act(() => screen.getByRole('button', { name: 'Clear target' }).click());

    expect(requests).toEqual([]);
  });

  test('Close Tab closes the diagram it was pressed in, even when another tab opens while its label is saved', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(<BridgeCloseActiveHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await waitFor(() => expect(screen.getByTestId('active-tab').textContent).toBe(OTHER_TAB_ID));
    const saving = Promise.withResolvers<boolean>();
    const canvas = document.createElement('div');
    canvas.className = 'ok-mermaid-svg';
    canvas.tabIndex = 0;
    document.body.append(canvas);
    onTestFinished(() => canvas.remove());
    trackDiagramCanvas(canvas, { commitEdit: () => saving.promise, saveOpenLabel() {} });
    canvas.focus();

    stub.fire('close-active-tab-or-window');
    act(() => screen.getByRole('button', { name: 'Open new' }).click());
    const opened = screen.getByTestId('active-new-tab').textContent;
    expect(opened).not.toBe('');
    await act(async () => saving.resolve(true));

    await waitFor(() => expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID));
    expect(screen.getByTestId('active-new-tab').textContent).toBe(opened);
  });

  test('the desktop Close Tab command closes the tabs one by one, leaves no blank tab, and then closes the window', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(<BridgeCloseActiveHarness bridge={stub.bridge} />, { wrapper: ProviderHarness });
    await waitFor(() =>
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`),
    );

    stub.fire('close-active-tab-or-window');
    expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    stub.fire('close-active-tab-or-window');
    expect(screen.getByTestId('open-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-tab').textContent).toBe('');
    expect(screen.getByTestId('new-tabs').textContent).toBe('');
    expect(screen.getByTestId('active-new-tab').textContent).toBe('');
    expect(stub.dispatched).not.toHaveBeenCalled();

    stub.fire('close-active-tab-or-window');
    expect(stub.dispatched.mock.calls).toEqual([[CLOSE_WINDOW]]);
  });

  test.each(['note', 'lone-file'] as const)(
    'desktop close-active-tab-or-window closes a %s window, which shows one page and no tabs, instead of emptying it',
    async (windowKind) => {
      seedActiveOtherTabSession();
      window.location.hash = '#/First.md';
      const stub = makeEditorBridgeStub(
        persistedTabSession(
          [OTHER_TAB_ID],
          [],
          OTHER_TAB_ID,
          new Date('2026-05-13T00:00:00.000Z').toISOString(),
        ),
      );
      render(<BridgeCloseActiveHarness bridge={{ ...stub.bridge, windowKind }} />, {
        wrapper: ProviderHarness,
      });
      await waitFor(() => expect(screen.getByTestId('open-tabs').textContent).not.toBe(''));

      stub.fire('close-active-tab-or-window');

      expect(stub.dispatched.mock.calls).toEqual([[CLOSE_WINDOW]]);
      expect(screen.getByTestId('open-tabs').textContent).not.toBe('');
    },
  );

  test('closing a page window without a comment that could not be saved asks once, and asks again only if the window stays', async () => {
    onTestFinished(resetLeaveRequestsForTests);
    onTestFinished(
      registerCommentDraftFlush(async () => {
        throw new Error('quota');
      }),
    );
    const stub = makeEditorBridgeStub();
    render(<BridgeCloseActiveHarness bridge={{ ...stub.bridge, windowKind: 'note' }} />, {
      wrapper: ProviderHarness,
    });
    const closingIsHeld = () =>
      !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

    stub.fire('close-active-tab-or-window');
    await waitFor(() => expect(currentLeaveRequests()).toHaveLength(1));
    expect(closingIsHeld()).toBe(true);
    expect(stub.dispatched).not.toHaveBeenCalled();
    await act(async () => currentLeaveRequests()[0]?.leave.run());

    expect(stub.dispatched.mock.calls).toEqual([[CLOSE_WINDOW]]);
    expect(closingIsHeld()).toBe(false);
    expect(closingIsHeld()).toBe(true);
  });

  test('desktop close-active-tab-or-window leaves the tabs and the window alone while a dialog over the editor holds its menu', async () => {
    seedActiveOtherTabSession();
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [PINNED_TAB_ID, OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-05-13T00:00:00.000Z').toISOString(),
      ),
    );
    render(
      <>
        <BridgeCloseActiveHarness bridge={stub.bridge} />
        <EditorMenuHold />
      </>,
      { wrapper: ProviderHarness },
    );
    await new Promise((r) => setTimeout(r, 0));

    stub.fire('close-active-tab-or-window');

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
    expect(stub.dispatched).not.toHaveBeenCalled();
  });
});

const REORDER_A = docTabId('A');
const REORDER_B = docTabId('B');
const REORDER_C = docTabId('C');

function seedReorderSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [REORDER_A, REORDER_B, REORDER_C],
        [REORDER_A],
        REORDER_A,
        new Date('2026-05-16T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function ReorderHarness({
  newOrder,
  draggedTabId,
}: {
  newOrder: readonly string[];
  draggedTabId: string;
}) {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="pinned-tabs">{ctx.pinnedTabIds.join('|')}</span>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <button
        type="button"
        onClick={() => ctx.reorderTabsInPane(ctx.focusedPaneId, newOrder, draggedTabId)}
      >
        Reorder
      </button>
    </>
  );
}

describe('DocumentContext reorderTabsInPane — order + drag-mutable pin', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('dragging the lone pinned tab out of the pinned zone unpins it (wired end-to-end)', async () => {
    seedReorderSession();
    render(
      <ReorderHarness newOrder={[REORDER_B, REORDER_A, REORDER_C]} draggedTabId={REORDER_A} />,
      {
        wrapper: ProviderHarness,
      },
    );

    expect(screen.getByTestId('pinned-tabs').textContent).toBe(REORDER_A);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Reorder' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      `${REORDER_B}|${REORDER_A}|${REORDER_C}`,
    );
    expect(screen.getByTestId('visible-tabs').textContent).toBe(
      `${REORDER_B}|${REORDER_A}|${REORDER_C}`,
    );
    expect(screen.getByTestId('pinned-tabs').textContent).toBe('');
  });

  test('reorderTabsInPane commits a new-tab-placeholder reorder among doc-tabs (QA-024)', async () => {
    seedReorderSession();
    function NewTabReorderHarness() {
      const ctx = useDocumentContext();
      return (
        <>
          <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
          <button
            type="button"
            onClick={() => {
              ctx.openNewTab();
            }}
          >
            New tab
          </button>
          <button
            type="button"
            onClick={() => {
              const visible = ctx.visibleTabIds;
              const newTabId = ctx.newTabIds[0];
              if (!newTabId) return;
              const next = visible.filter((id) => id !== newTabId);
              next.splice(1, 0, newTabId);
              ctx.reorderTabsInPane(ctx.focusedPaneId, next, newTabId);
            }}
          >
            Move new-tab to middle
          </button>
        </>
      );
    }
    render(<NewTabReorderHarness />, { wrapper: ProviderHarness });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New tab' }));
    const beforeReorder = screen.getByTestId('visible-tabs').textContent ?? '';
    const beforeParts = beforeReorder.split('|');
    expect(beforeParts).toEqual([REORDER_A, REORDER_B, REORDER_C, beforeParts[3] ?? '']);
    const newTabId = beforeParts[3];
    expect(newTabId).toMatch(/^new-tab:/);
    await user.click(screen.getByRole('button', { name: 'Move new-tab to middle' }));
    const afterParts = (screen.getByTestId('visible-tabs').textContent ?? '').split('|');
    expect(afterParts).toEqual([REORDER_A, newTabId, REORDER_B, REORDER_C]);
  });
});

const COLD_START_DOC = docTabId('event_watcher.md');
const SAME_STEM_MD_TAB = docTabId('foo.md');
const SAME_STEM_MDX_TAB = docTabId('foo.mdx');

function seedColdStartSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [COLD_START_DOC],
        [],
        COLD_START_DOC,
        new Date('2026-06-07T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function seedSameStemActiveMdxSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [SAME_STEM_MD_TAB, SAME_STEM_MDX_TAB],
        [],
        SAME_STEM_MDX_TAB,
        new Date('2026-06-07T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function ColdStartSyncHarness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <button
        type="button"
        onClick={() =>
          ctx.syncOpenTabsWithKnownTargets({
            pages: new Set(),
            folderPaths: new Set(),
            assetPaths: new Set(),
          })
        }
      >
        Sync empty pages
      </button>
    </>
  );
}

describe('DocumentContext syncOpenTabsWithKnownTargets — cold-start hash preservation', () => {
  afterEach(() => {
    cleanup();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  const LOGO = { kind: 'asset', target: 'logo.png', assetPath: 'logo.png' } as const;

  async function renderTabs() {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    onTestFinished(__resetPageListCacheForTests);
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const sync = ({ pages = [], assetPaths = [] }: { pages?: string[]; assetPaths?: string[] }) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(pages),
          folderPaths: new Set(),
          assetPaths: new Set(assetPaths),
          filePaths: new Set(),
        }),
      );
    return { result, sync };
  }

  test.each([false, true])(
    'a direct URL opens the replacement while preserving a moved saved tab (moved=%s)',
    async (moved) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      window.location.hash = '#/event_watcher.md';
      const items = (docId: string) =>
        listedTabItems([
          { kind: 'document', documentPath: 'event_watcher.md', docId, path: 'event_watcher.md' },
        ]);
      const old = items('old');
      const key = old.byAddress.get(COLD_START_DOC);
      if (!key) throw new Error('Expected the saved tab to have a key');
      window.localStorage.setItem(
        TAB_SESSION_NAME,
        JSON.stringify({
          ...persistedTabSession([key], [], key, null),
          tabAddresses: { [key]: COLD_START_DOC },
        }),
      );
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      const replacement = listedTabItems([
        {
          kind: 'document',
          documentPath: 'event_watcher.md',
          docId: 'replacement',
          path: 'event_watcher.md',
        },
        ...(moved
          ? [{ kind: 'document', documentPath: 'archive.md', docId: 'old', path: 'archive.md' }]
          : []),
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(moved ? ['event_watcher.md', 'archive.md'] : ['event_watcher.md']),
          folderPaths: new Set(),
          assetPaths: new Set(),
          index: documentIndexOf(
            new Set([storedDocumentPath('event_watcher.md')]),
            true,
            replacement,
          ),
        }),
      );
      expect(result.current.activeTabId).toBe(COLD_START_DOC);
      if (moved) expect(result.current.openTabs).toContain('archive.md');
      expect(
        JSON.parse(window.localStorage.getItem(TAB_SESSION_NAME) ?? '{}').panes[0].activeTabId,
      ).toBe(replacement.byAddress.get(COLD_START_DOC));
      expect(window.location.hash).toBe('#/event_watcher.md');
    },
  );

  test('promotes a pinned draft to its ID, restores it across a move and rejects a replacement at its path', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const renderTabs = () => renderHook(useDocumentContext, { wrapper: ProviderHarness });
    const first = renderTabs();
    await waitFor(() => expect(first.result.current.tabSessionLoaded).toBe(true));
    act(() => first.result.current.openDocument('draft.md'));
    act(() => first.result.current.pinTab('draft.md'));
    const targets = (documentPath: string, docId?: string) => ({
      pages: new Set([documentPath]),
      folderPaths: new Set<string>(),
      assetPaths: new Set<string>(),
      index: documentIndexOf(
        new Set(),
        true,
        listedTabItems([{ kind: 'document', documentPath, docId, path: documentPath }]),
      ),
    });
    const saved = () => JSON.parse(window.localStorage.getItem(TAB_SESSION_NAME) ?? '{}').panes[0];
    act(() => first.result.current.syncOpenTabsWithKnownTargets(targets('draft.md')));
    expect(saved().openTabs).toEqual(['draft.md']);
    act(() => first.result.current.syncOpenTabsWithKnownTargets(targets('draft.md', 'd1')));
    const key = saved().openTabs[0];
    expect(key).toContain('d1');
    expect(saved().pinnedTabIds).toEqual([key]);
    first.unmount();
    window.location.hash = '';
    const { result } = renderTabs();
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() => result.current.syncOpenTabsWithKnownTargets(targets('moved/draft.md', 'd1')));
    expect(result.current.openTabs).toEqual(['moved/draft.md']);
    expect(result.current.pinnedTabIds).toEqual(['moved/draft.md']);
    expect(saved().activeTabId).toBe(key);
    act(() => result.current.syncOpenTabsWithKnownTargets(targets('moved/draft.md', 'd2')));
    expect(result.current.openTabs).toEqual([]);
  });

  test.each(['nothing', 'the same listing with a new page', 'a re-read of the old listing'])(
    'a removed Brain skill opened again stays in front when %s arrives before its returned listing',
    async (between) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      const skill = '.agents/skills/triage/SKILL.md';
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      const listing = (docId: string) =>
        listedTabItems([
          { kind: 'document', documentPath: 'note.md', path: 'note.md', docId: 'note' },
          { kind: 'document', documentPath: skill, path: skill, docId },
        ]);
      const sync = (items: ReturnType<typeof listing>, pages = ['note.md', skill]) =>
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(pages),
            assetPaths: new Set(),
            folderPaths: new Set(),
            index: documentIndexOf(new Set(), true, items),
          }),
        );
      const openSkill = () =>
        act(() =>
          result.current.openTarget(docNavigationTarget(skill, 'studio'), {
            disposition: 'preview',
          }),
        );

      const original = listing('original');
      sync(original);
      act(() => result.current.openDocument('note.md'));
      openSkill();
      expect(result.current.activePath).toBe(skill);
      const { activeProvider, providerPool } = result.current;
      if (!activeProvider || !providerPool) throw new Error('Expected the original skill editor');
      const clearing = vi.spyOn(providerPool, 'closeAndClearPersistence');
      onTestFinished(() => clearing.mockRestore());
      await act(async () => {
        activeProvider.permissionDeniedHandler('doc-deleted');
        await clearing.mock.results[0]?.value;
      });
      expect(result.current.openTabs).toEqual(['note.md']);
      expect(clearing).toHaveBeenCalledExactlyOnceWith(skill, false, 'document-deleted');

      openSkill();
      if (between === 'the same listing with a new page')
        sync(original, ['note.md', skill, 'draft.md']);
      if (between === 'a re-read of the old listing') sync(listing('original'));
      expect(result.current.activePath).toBe(skill);
      sync(listing('returned'));
      expect(result.current.activePath).toBe(skill);
      expect(result.current.documentViewOf(skill)).toBe('studio');
      expect(result.current.openTabs).toEqual(['note.md', skill]);

      sync(listing('another'));
      expect(result.current.openTabs).toEqual(['note.md']);
    },
  );

  test('a skill retargeted to Global and back under the relocation hold stays selected when its returned listing arrives', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const name = 'triage';
    const skill = `.agents/skills/${name}/SKILL.md`;
    const globalSkillTab = skillFileTabId({ scope: 'global', name, path: 'SKILL.md' });
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listSkill = (docId: string) => {
      const items = listedTabItems([
        { kind: 'document', documentPath: 'note.md', path: 'note.md', docId: 'note' },
        { kind: 'document', documentPath: skill, path: skill, docId },
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['note.md', skill]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
    };
    const followMove = (from: string, to: string) =>
      act(() =>
        result.current.remapTabIds((id) => (id === from ? to : id), { preservePreview: true }),
      );

    listSkill('original');
    act(() => result.current.openDocument('note.md'));
    act(() =>
      result.current.openTarget(docNavigationTarget(skill, 'studio'), { disposition: 'preview' }),
    );
    expect(result.current.activePath).toBe(skill);
    const { activeProvider, providerPool } = result.current;
    if (!activeProvider || !providerPool) throw new Error('Expected the original skill editor');
    const clearing = vi.spyOn(providerPool, 'closeAndClearPersistence');
    onTestFinished(() => clearing.mockRestore());

    beginSkillRelocation('project', name);
    try {
      await act(async () => {
        activeProvider.permissionDeniedHandler('doc-deleted');
        await clearing.mock.results[0]?.value;
      });
      expect(result.current.openTabs).toEqual(['note.md', skill]);
      followMove(skill, globalSkillTab);
    } finally {
      endSkillRelocation('project', name);
    }
    expect(result.current.openTabs).toEqual(['note.md', globalSkillTab]);

    followMove(globalSkillTab, skill);
    expect(result.current.activePath).toBe(skill);
    listSkill('returned');
    expect(result.current.activePath).toBe(skill);
    expect(result.current.openTabs).toEqual(['note.md', skill]);
  });

  test('a page renamed and undone before a listing shows the rename follows a later move after it is closed and reopened', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const listPage = (documentPath: string) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['note', documentPath]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems([
              { kind: 'document', documentPath: 'note', path: 'note.md', docId: 'note' },
              { kind: 'document', documentPath, path: `${documentPath}.md`, docId: 'plan' },
            ]),
          ),
        }),
      );
    const followMove = (from: string, to: string) =>
      act(() => result.current.remapTabIds((id) => (id === from ? to : id)));

    listPage('plan');
    act(() => result.current.openDocument('note'));
    act(() => result.current.pinTab('note'));
    act(() => result.current.openDocument('plan'));
    expect(result.current.openTabs).toEqual(['note', 'plan']);
    followMove('plan', 'renamed');
    followMove('renamed', 'plan');
    listPage('plan');
    expect(result.current.openTabs).toEqual(['note', 'plan']);

    act(() => result.current.closeTab('plan'));
    expect(result.current.openTabs).toEqual(['note']);
    act(() => result.current.reopenClosedTab());
    expect(result.current.openTabs).toEqual(['note', 'plan']);
    act(() => result.current.openDocument('note'));
    const pool = result.current.providerPool;
    const entry = pool?.entries.get('plan');
    if (!pool || !entry) throw new Error('Expected a pooled background editor');
    act(() => pool.session.suspendSubscription(entry.provider));

    listPage('archive/plan');
    expect(result.current.openTabs).toEqual(['note', 'archive/plan']);
  });

  test.each(['before', 'after', 'deleted'])(
    'reconciles a suspended background tab before or after a listing change (%s)',
    async (timing) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      act(() =>
        result.current.openTarget(
          { kind: 'doc', documentPath: 'notes', target: 'notes' },
          { itemId: 'first' },
        ),
      );
      act(() => result.current.pinTab('notes'));
      act(() => result.current.openDocument('other'));
      const pool = result.current.providerPool;
      const entry = pool?.entries.get('notes');
      if (!pool || !entry) throw new Error('Expected a pooled background editor');
      entry.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'first');
      const carry = vi.spyOn(pool, 'renameAndClearPersistence');
      const suspend = () => act(() => pool.session.suspendSubscription(entry.provider));
      if (timing === 'before') suspend();
      const moved = timing !== 'deleted';
      const items = listedTabItems(
        moved
          ? [{ kind: 'document', documentPath: 'moved', path: 'moved.md', docId: 'first' }]
          : [],
      );
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(moved ? ['other', 'moved'] : ['other']),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
      if (timing !== 'before') {
        expect(result.current.openTabs).toContain('notes');
        suspend();
      }
      if (moved) {
        await waitFor(() => expect(carry).toHaveBeenCalled());
        await act(() => carry.mock.results[0]?.value);
      }
      await waitFor(() =>
        expect(result.current.openTabs).toEqual(moved ? ['moved', 'other'] : ['other']),
      );
      expect(result.current.activeTabId).toBe('other');
      expect(result.current.pinnedTabIds).toEqual(moved ? ['moved'] : []);
      if (moved) expect(carry).toHaveBeenCalledWith('notes', 'moved', expect.any(Function));
      else expect(carry).not.toHaveBeenCalled();
    },
  );

  test('a second move during an edit carry leaves the tab where its edits were carried', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'notes', target: 'notes' },
        { itemId: 'first' },
      ),
    );
    act(() => result.current.openDocument('other'));
    const pool = result.current.providerPool;
    const entry = pool?.entries.get('notes');
    if (!pool || !entry) throw new Error('Expected a pooled background editor');
    entry.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'first');
    const carried: [string, string][] = [];
    const carriedPool = pool as unknown as {
      executeRenameAndClearPersistence: (from: string, to: string) => Promise<void>;
    };
    const execute = carriedPool.executeRenameAndClearPersistence.bind(pool);
    vi.spyOn(carriedPool, 'executeRenameAndClearPersistence').mockImplementation((from, to) => {
      carried.push([from, to]);
      return execute(from, to);
    });
    const sync = (movedTo: string) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['other', 'notes', movedTo]),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems([
              { kind: 'document', documentPath: 'notes', path: 'notes.md', docId: 'second' },
              { kind: 'document', documentPath: movedTo, path: `${movedTo}.md`, docId: 'first' },
            ]),
          ),
        }),
      );
    sync('moved');
    sync('moved-again');
    await waitFor(() => expect(result.current.openTabs).toContain('moved-again'));
    await waitFor(() => expect(carried.at(-1)?.[1]).toBe('moved-again'));
    expect(carried.map(([from]) => from)).toEqual([
      'notes',
      ...carried.slice(0, -1).map(([, to]) => to),
    ]);
    expect(result.current.openTabs).not.toContain('moved');
  });

  test('two open documents that swap paths both stay open', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'alpha', target: 'alpha' },
        { itemId: 'a' },
      ),
    );
    act(() => result.current.pinTab('alpha'));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'beta', target: 'beta' },
        { itemId: 'b' },
      ),
    );
    const pool = result.current.providerPool;
    const alpha = pool?.entries.get('alpha');
    const beta = pool?.entries.get('beta');
    if (!pool || !alpha || !beta) throw new Error('Expected two pooled editors');
    alpha.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'a');
    beta.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'b');
    act(() =>
      result.current.syncOpenTabsWithKnownTargets({
        pages: new Set(['alpha', 'beta']),
        assetPaths: new Set(),
        folderPaths: new Set(),
        index: documentIndexOf(
          new Set(),
          true,
          listedTabItems([
            { kind: 'document', documentPath: 'alpha', path: 'alpha.md', docId: 'b' },
            { kind: 'document', documentPath: 'beta', path: 'beta.md', docId: 'a' },
          ]),
        ),
      }),
    );
    await waitFor(() => expect(result.current.pinnedTabIds).toEqual(['beta']));
    expect([...result.current.openTabs].sort()).toEqual(['alpha', 'beta']);
    expect(result.current.activeTabId).toBe('alpha');
  });

  test.each(['during', 'after', 'replaced again'])(
    'a move and replacement follows the original ID through lineage recovery (%s)',
    async (when) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      act(() =>
        result.current.openTarget(
          { kind: 'doc', documentPath: 'notes', target: 'notes' },
          { itemId: 'first' },
        ),
      );
      const pool = result.current.providerPool;
      const entry = pool?.entries.get('notes');
      if (!pool || !entry) throw new Error('Expected a pooled editor');
      act(() => {
        entry.provider.permissionDeniedHandler('doc-lineage-mismatch');
      });
      if (when !== 'during')
        await waitFor(() => {
          expect(pool.getActivePath()).toBe('notes');
          expect(pool.getActive()).not.toBe(entry);
        });
      const replacement = when === 'replaced again' ? 'elsewhere' : 'notes';
      if (when === 'replaced again') {
        const reopened = pool.getActive();
        if (!reopened) throw new Error('Expected the replacement editor');
        reopened.provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'second');
      }
      const items = listedTabItems([
        { kind: 'document', documentPath: replacement, path: `${replacement}.md`, docId: 'second' },
        { kind: 'document', documentPath: 'moved', path: 'moved.md', docId: 'first' },
      ]);
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set([replacement, 'moved']),
          assetPaths: new Set(),
          folderPaths: new Set(),
          index: documentIndexOf(new Set(), true, items),
        }),
      );
      if (when === 'during') await act(async () => pool.closeAndClearPersistence('notes'));
      expect(result.current.openTabs).toEqual(['moved']);
      expect(result.current.activeTabId).toBe('moved');
      expect(pool.getActivePath()).toBe('moved');
    },
  );

  test.each([
    ['a click on its row in Files', 'clicked'],
    ['a hover over its row in Files', 'listed'],
    ['its address', 'listed'],
  ])(
    'a page opened by %s names the %s page, so the server can answer where it moved',
    async (gesture, named) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['plan.md']),
          folderPaths: new Set(),
          assetPaths: new Set(),
          index: documentIndexOf(
            new Set([storedDocumentPath('plan.md')]),
            true,
            listedTabItems([
              { kind: 'document', documentPath: 'plan.md', docId: 'listed', path: 'plan.md' },
            ]),
          ),
        }),
      );
      act(() => {
        if (gesture === 'a hover over its row in Files') result.current.prewarm('plan.md');
        else
          result.current.openTarget(
            docNavigationTarget('plan.md', 'plain'),
            gesture === 'its address' ? undefined : { itemId: 'clicked' },
          );
      });
      const token = await window.__providerPool?.peek('plan.md')?.provider.getToken();
      expect(JSON.parse(token ?? '{}')).toMatchObject({ expectedDocumentId: named });
    },
  );

  function listPages(
    { result }: Awaited<ReturnType<typeof renderTabs>>,
    names: Readonly<Partial<Record<string, string>>>,
  ) {
    const rows = Object.entries(names).map(([documentPath, docId]) => ({
      kind: 'document' as const,
      documentPath,
      docId,
      path: documentPath,
    }));
    const index = documentIndexOf(
      new Set(Object.keys(names).map((name) => storedDocumentPath(name))),
      true,
      listedTabItems(rows),
    );
    const sync = () =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(Object.keys(names)),
          folderPaths: new Set(),
          assetPaths: new Set(),
          index,
        }),
      );
    sync();
    return { syncAgain: sync };
  }

  async function listDraftPage() {
    const tabs = await renderTabs();
    const { result } = tabs;
    const list = (names: Parameters<typeof listPages>[1]) => listPages(tabs, names);
    const clickDraft = (from: string) =>
      act(() =>
        result.current.openTarget(
          docNavigationTarget('draft.md', 'plain'),
          from === 'Files' ? { itemId: 'old' } : undefined,
        ),
      );
    const loadDraft = (docId: string) => {
      const entry = result.current.providerPool?.entries.get('draft.md');
      if (!entry) throw new Error('Expected a pooled editor');
      const { provider } = entry;
      act(() => {
        provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, docId);
        provider.document.getText('source').insert(0, `Words of ${docId}`);
      });
      return provider;
    };
    const serverOpens = (docId: string) => {
      const provider = loadDraft(docId);
      act(() => {
        provider.synced = true;
      });
    };
    const serverMovesDraft = () =>
      act(() =>
        result.current.activeProvider?.permissionDeniedHandler('rename-redirect:proposal.md'),
      );
    list({ 'draft.md': 'old' });
    return { result, list, clickDraft, loadDraft, serverOpens, serverMovesDraft };
  }

  const REPLACED = { 'proposal.md': 'old', 'draft.md': 'new' };

  test.for(
    ['Files', 'a link'].flatMap((from) => [
      { from, meanwhile: 'was renamed and another took its name', now: REPLACED },
      { from, meanwhile: 'was deleted and made anew', now: { 'draft.md': 'new' } },
    ]),
  )(
    'while the list is being read again, a click in $from opens the page that has the name now when the listed one $meanwhile',
    async ({ from, now }) => {
      const { result, list, clickDraft, loadDraft, serverOpens } = await listDraftPage();
      beginPageListRefresh();
      clickDraft(from);
      loadDraft('old');
      act(() => result.current.prewarm('notes.md'));
      const editor = result.current.tabMountKeys?.get('draft.md');
      expect(editor).toBeDefined();

      list(now);
      expect(result.current.openTabs).toEqual(['draft.md']);
      expect(result.current.activePath).toBe('draft.md');
      expect(result.current.tabMountKeys?.get('draft.md')).toBe(editor);
      expect(loadOmnibarRecents().map(({ path }) => path)).toEqual(['draft.md']);

      serverOpens('new');
      list({ 'archive.md': 'new', 'draft.md': 'third' });
      await waitFor(() => expect(result.current.openTabs).toEqual(['archive.md']));
    },
  );

  test.for([
    {
      item: 'a folder',
      names: { clicked: 'team', renamed: 'team 2025', later: 'team 2026' },
      target: { kind: 'folder' as const, target: 'team', folderPath: 'team' },
      row: (path: string, id: string) => ({ kind: 'folder' as const, path, folderId: id }),
      tabId: folderTabId,
    },
    {
      item: 'a page above the size limit',
      names: { clicked: 'team.md', renamed: 'team 2025.md', later: 'team 2026.md' },
      target: {
        kind: 'large-file' as const,
        target: 'team.md',
        documentPath: 'team.md',
        size: 2,
        limit: 1,
      },
      row: (path: string, id: string) => ({
        kind: 'document' as const,
        documentPath: path,
        docId: id,
        path,
      }),
      tabId: (path: string) => path,
    },
  ])(
    'while the list is being read again, a click on $item opens the one that has the name now, which its tab follows from then on',
    async ({ names, target, row, tabId }) => {
      const { result } = await renderTabs();
      const indexOf = (ids: Readonly<Record<string, string>>) =>
        documentIndexOf(
          new Set(),
          true,
          listedTabItems(Object.entries(ids).map(([path, id]) => row(path, id))),
        );
      const sync = (index: ReturnType<typeof documentIndexOf>) =>
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(Object.values(names)),
            folderPaths: new Set(Object.values(names)),
            assetPaths: new Set(),
            index,
          }),
        );
      const outdated = indexOf({ [names.clicked]: 'old' });
      sync(outdated);
      beginPageListRefresh();
      act(() => result.current.openTarget(target, { itemId: 'old' }));

      sync(outdated);
      sync(indexOf({ [names.renamed]: 'old', [names.clicked]: 'new' }));
      expect(result.current.openTabs).toEqual([tabId(names.clicked)]);
      sync(indexOf({ [names.later]: 'new', [names.clicked]: 'third' }));
      expect(result.current.openTabs).toEqual([tabId(names.later)]);
    },
  );

  test.for([
    { from: 'Files, once the list knows both', opened: null, listed: REPLACED, itemId: 'old' },
    {
      from: 'a link, before the list knows the new one',
      opened: 'new',
      listed: { 'proposal.md': 'old' },
      itemId: undefined,
    },
  ])(
    'the page that was renamed can be opened beside the one that took its name from $from',
    async ({ opened, listed, itemId }) => {
      const { result, list, clickDraft, serverOpens } = await listDraftPage();
      beginPageListRefresh();
      clickDraft('Files');
      if (opened !== null) serverOpens(opened);
      list(listed);
      act(() => result.current.pinTab('draft.md'));
      act(() =>
        result.current.openTarget(docNavigationTarget('proposal.md', 'plain'), {
          ...(itemId !== undefined && { itemId }),
        }),
      );
      expect(result.current.openTabs).toEqual(['draft.md', 'proposal.md']);
      expect(new Set(result.current.tabMountKeys?.values()).size).toBe(2);
    },
  );

  test('a click opens the page that has the name now when the last list knows only that the other one was renamed', async () => {
    const { result, list, clickDraft } = await listDraftPage();
    const reading = beginPageListRefresh();
    clickDraft('Files');
    list({ 'proposal.md': 'old' });
    endPageListRefresh(reading);
    const provider = result.current.activeProvider;
    act(() => provider?.permissionDeniedHandler('doc-lineage-mismatch'));
    await waitFor(() => expect(result.current.activeProvider ?? provider).not.toBe(provider));
    expect(result.current.openTabs).toEqual(['draft.md']);
  });

  test.for([
    { change: 'the rename', listed: { 'draft.md': 'old' } },
    { change: 'another page took the name', listed: { 'proposal.md': 'old' } },
  ])(
    'a click opens the page that has the name now, also when a list from before $change arrives first',
    async ({ listed }) => {
      const { result, list, clickDraft } = await listDraftPage();
      beginPageListRefresh();
      clickDraft('Files');
      list(listed);
      act(() => result.current.activeProvider?.permissionDeniedHandler('doc-lineage-mismatch'));
      list(REPLACED);
      expect(result.current.openTabs).toEqual(['draft.md']);
      expect(result.current.activePath).toBe('draft.md');
    },
  );

  test('a page opened while the list is being read again takes its tab along when it is renamed afterwards', async () => {
    const { result, list, clickDraft, serverOpens } = await listDraftPage();
    beginPageListRefresh();
    clickDraft('Files');
    serverOpens('old');
    act(() => result.current.activeProvider?.permissionDeniedHandler('doc-lineage-mismatch'));
    list(REPLACED);
    await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
  });

  test('a page that the server is moving keeps its tab when another takes its name meanwhile', async () => {
    const { result, list, clickDraft, serverMovesDraft } = await listDraftPage();
    beginPageListRefresh();
    clickDraft('Files');
    serverMovesDraft();
    list(REPLACED);
    await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
    list(REPLACED);
    expect(result.current.openTabs).toEqual(['proposal.md']);
  });

  test('a tab activated while the list joins a server redirect keeps typing', async () => {
    const { result, list, clickDraft, serverOpens } = await listDraftPage();
    clickDraft('Files');
    serverOpens('old');
    act(() => result.current.pinTab('draft.md'));
    act(() => result.current.openDocument('notes.md'));
    const behind = result.current.providerPool?.peek('draft.md')?.provider;
    act(() => behind?.permissionDeniedHandler('rename-redirect:proposal.md'));
    list(REPLACED);
    act(() => result.current.activateTab('draft.md'));
    openPageOnScreen('draft.md').view.focus();
    await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
    await userEvent.keyboard('noon');
    expect(openPageOnScreen('proposal.md').getText()).toBe('noon');
  });

  test('a second redirect before the page reopens keeps the cursor and the letters waiting for it', async () => {
    const { result, clickDraft, serverOpens, serverMovesDraft } = await listDraftPage();
    clickDraft('Files');
    serverOpens('old');
    const provider = result.current.activeProvider;
    if (!provider) throw new Error('Expected an open page');
    const editor = openPageOnScreen('draft.md');
    editor.commands.setContent('<p>A plan</p>');
    editor.commands.setTextSelection(3);
    editor.view.focus();
    mountTiptapEditor({
      documentPath: 'draft.md',
      container: document.createElement('div'),
      factory: () => ({
        editor,
        ydoc: provider.document,
        ytext: provider.document.getText('source'),
        provider,
      }),
    });
    onTestFinished(() => {
      __resetCacheForTests();
      __resetRenameSnapshotStore();
    });

    serverMovesDraft();
    await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
    await userEvent.keyboard('new ');
    act(() => result.current.activeProvider?.permissionDeniedHandler('rename-redirect:final.md'));
    await waitFor(() => expect(result.current.activePath).toBe('final.md'));

    expect.soft(peekRenameSnapshot('final.md')?.selection).toMatchObject({ anchor: 3, head: 3 });
    expect(openPageOnScreen('final.md').getText()).toBe('new ');
  });

  test.for([
    { name: 'is free', listed: { 'final.md': 'old' }, answer: 'rename-redirect:final.md' },
    {
      name: 'belongs to another page now',
      listed: { 'final.md': 'old', 'proposal.md': 'new' },
      answer: 'doc-lineage-mismatch',
    },
  ])(
    'a list that arrives while the server closes a page renamed twice leaves the cursor with the page when the name in between $name',
    async ({ listed, answer }) => {
      const { result, list, clickDraft, serverOpens, serverMovesDraft } = await listDraftPage();
      clickDraft('Files');
      serverOpens('old');
      openPageOnScreen('draft.md').view.focus();
      const pool = result.current.providerPool;
      if (!pool) throw new Error('Expected an open page');
      const listing = vi.fn(() => list(listed));
      onTestFinished(
        pool.onEvict((path) => {
          if (path === 'draft.md') queueMicrotask(listing);
        }),
      );

      serverMovesDraft();
      await waitFor(() => expect(listing).toHaveBeenCalled());
      await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
      await userEvent.keyboard('no');
      act(() => result.current.activeProvider?.permissionDeniedHandler(answer));
      await waitFor(() => expect(result.current.activePath).toBe('final.md'));
      await userEvent.keyboard('on');
      expect(openPageOnScreen('final.md').getText()).toBe('noon');
    },
  );

  test.for([
    { when: 'before that page opens', known: { 'final.md': 'old', 'proposal.md': 'new' } },
    { when: 'once it is open', known: { 'proposal.md': 'old' } },
  ])(
    'letters typed under a name that another page has taken reach their own page when the list says so $when',
    async ({ when, known }) => {
      const { result, list, clickDraft, serverOpens, serverMovesDraft } = await listDraftPage();
      clickDraft('Files');
      serverOpens('old');
      openPageOnScreen('draft.md', 'old').view.focus();
      serverMovesDraft();
      await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
      await userEvent.keyboard('no');
      list(known);
      if (when === 'once it is open') {
        const refused = result.current.activeProvider;
        act(() => refused?.permissionDeniedHandler('doc-lineage-mismatch'));
        const opened = await waitFor(() => {
          const { activeProvider } = result.current;
          if (activeProvider === null || activeProvider === refused)
            throw new Error('Not open yet');
          return activeProvider;
        });
        act(() => {
          opened.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'new');
          opened.synced = true;
        });
        expect(openPageOnScreen('proposal.md', 'new').getText()).toBe('');
        list({ 'final.md': 'old', 'proposal.md': 'new' });
      }
      await waitFor(() => expect(result.current.activePath).toBe('final.md'));
      await userEvent.keyboard('on');
      expect(openPageOnScreen('final.md', 'old').getText()).toBe('noon');
    },
  );

  async function openDraftOfLastVisit() {
    const key = tabItemKey('draft.md', 'old');
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify({
        ...persistedTabSession([key], [], key, null),
        tabAddresses: { [key]: 'draft.md' },
      }),
    );
    const tabs = await renderTabs();
    const pool = tabs.result.current.providerPool;
    if (!pool) throw new Error('Expected an open page');
    pool.setExpectedServerInstanceId('server');
    const { persistence, provider } = await waitFor(() => {
      const entry = pool.peek('draft.md');
      if (entry?.kind !== 'active' || !entry.persistence) throw new Error('No copy is kept yet');
      return { persistence: entry.persistence, provider: entry.provider };
    });
    await persistence.whenSynced;
    provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'old');
    return { tabs, result: tabs.result, persistence };
  }

  test('a page of the last visit that nobody types in has its new name as soon as the first list is there', async () => {
    const { tabs, result } = await openDraftOfLastVisit();
    listPages(tabs, { 'proposal.md': 'old' });
    expect(result.current.activePath).toBe('proposal.md');
    expect(result.current.activeProvider).not.toBeNull();
  });

  test('a page of the last visit opens under its new name when its copy changes while it moves and then cannot be read', async () => {
    const { tabs, result, persistence } = await openDraftOfLastVisit();
    openPageOnScreen('draft.md', 'old').view.focus();
    const clear = persistence.clearData.bind(persistence);
    const reading = vi.spyOn(indexedDB, 'databases');
    const clearing = vi.spyOn(persistence, 'clearData').mockImplementationOnce(async (rows) => {
      const elsewhere = new Y.Doc();
      elsewhere.getText('source').insert(0, 'Another window');
      const copy = (await indexedDB.databases()).find(({ name }) => name?.endsWith(':draft.md'));
      if (copy?.name === undefined) throw new Error('No copy is kept');
      await writeRowsAsAnotherTab(copy.name, [Y.encodeStateAsUpdate(elsewhere)]);
      await clear(rows).finally(() =>
        reading.mockRejectedValueOnce(new DOMException('Storage unavailable', 'UnknownError')),
      );
    });
    onTestFinished(() => {
      reading.mockRestore();
      clearing.mockRestore();
    });

    listPages(tabs, { 'proposal.md': 'old' });
    await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
    expect(result.current.activeProvider).not.toBeNull();
    await expect(clearing.mock.results[0]?.value).rejects.toBeInstanceOf(StoredCopyChangedError);
    expect(reading.mock.settledResults).toContainEqual(
      expect.objectContaining({ type: 'rejected' }),
    );
  });

  test('a page renamed elsewhere is back before its old copy is deleted, also when the list came before that', async () => {
    const { tabs, result, persistence } = await openDraftOfLastVisit();
    openPageOnScreen('draft.md', 'old').view.focus();
    const deletion = Promise.withResolvers<void>();
    const clear = persistence.clearData.bind(persistence);
    const clearing = vi
      .spyOn(persistence, 'clearData')
      .mockImplementationOnce((rows) => deletion.promise.then(() => clear(rows)));
    onTestFinished(() => {
      deletion.resolve();
      clearing.mockRestore();
    });

    act(() =>
      result.current.activeProvider?.permissionDeniedHandler('rename-redirect:proposal.md'),
    );
    listPages(tabs, { 'proposal.md': 'old' });
    await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
    expect(result.current.providerPool?.isRenamePending('draft.md')).toBe(true);
    await userEvent.keyboard('noon');
    expect(openPageOnScreen('proposal.md', 'old').getText()).toBe('noon');
  });

  test('a page behind that gets a new name just after the one in front leaves the cursor there', async () => {
    const { result, clickDraft, serverOpens, serverMovesDraft } = await listDraftPage();
    act(() => result.current.openDocument('notes.md'));
    act(() => result.current.pinTab('notes.md'));
    clickDraft('Files');
    serverOpens('old');
    openPageOnScreen('draft.md').view.focus();
    const behind = result.current.providerPool?.peek('notes.md')?.provider;

    serverMovesDraft();
    await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));
    act(() => behind?.permissionDeniedHandler('rename-redirect:minutes.md'));
    await waitFor(() => expect(result.current.openTabs).toEqual(['minutes.md', 'proposal.md']));
    await userEvent.keyboard('noon');
    expect(openPageOnScreen('proposal.md').getText()).toBe('noon');
  });

  test.for(['after', 'before'])(
    'a page in front keeps its ID when it follows a server redirect %s its words have loaded',
    async (when) => {
      const { result, clickDraft, serverOpens, serverMovesDraft } = await listDraftPage();
      clickDraft('Files');
      if (when === 'after') serverOpens('old');
      serverMovesDraft();
      await waitFor(() => expect(result.current.activePath).toBe('proposal.md'));

      const token = await result.current.activeProvider?.getToken();
      expect(JSON.parse(token ?? '{}')).toMatchObject({ expectedDocumentId: 'old' });
    },
  );

  test('a tab behind whose page the server has moved names that page when one goes to it', async () => {
    const { result, clickDraft, serverOpens } = await listDraftPage();
    clickDraft('Files');
    serverOpens('old');
    act(() => result.current.pinTab('draft.md'));
    act(() => result.current.openDocument('notes.md'));
    const behind = result.current.providerPool?.peek('draft.md')?.provider;
    act(() => behind?.permissionDeniedHandler('rename-redirect:proposal.md'));
    await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md', 'notes.md']));

    act(() => result.current.activateTab('proposal.md'));
    const token = await result.current.activeProvider?.getToken();
    expect(JSON.parse(token ?? '{}')).toMatchObject({ expectedDocumentId: 'old' });
  });

  test.for(['nowhere yet', 'in another tab', 'by a click on its name'])(
    'while the list is being read again, a page that is opened by its ID leads to its new name when another takes the old one and it is open %s',
    async (open) => {
      const { result, list, clickDraft, serverMovesDraft } = await listDraftPage();
      if (open === 'in another tab') {
        clickDraft('Files');
        serverMovesDraft();
        await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
        act(() => result.current.pinTab('proposal.md'));
        act(() => result.current.openDocument('notes.md'));
      }
      beginPageListRefresh();
      if (open === 'by a click on its name') clickDraft('Files');
      act(() =>
        result.current.openTarget(docNavigationTarget('draft.md', 'plain'), {
          itemId: 'old',
          followsItem: true,
        }),
      );
      list({ ...REPLACED, 'notes.md': 'notes' });
      expect(result.current.activePath).toBe('proposal.md');
      expect(result.current.openTabs).not.toContain('draft.md');
    },
  );

  function hideWindow() {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    onTestFinished(() => visibility.mockRestore());
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    return {
      showWindow: () =>
        act(() => {
          visibility.mockReturnValue('visible');
          document.dispatchEvent(new Event('visibilitychange'));
        }),
    };
  }

  test.for(['shown', 'hidden'])(
    'a page that is open in a window that is %s keeps its words on screen until the list is read, when it was renamed and another took its name',
    async (state) => {
      const { result, list, clickDraft, serverOpens } = await listDraftPage();
      clickDraft('Files');
      serverOpens('old');
      const provider = result.current.activeProvider;
      if (state === 'shown') beginPageListRefresh();
      else onTestFinished(subscribeToReturn(schedulePageListRefresh));
      const { showWindow } = state === 'hidden' ? hideWindow() : { showWindow: () => {} };
      act(() => provider?.permissionDeniedHandler('doc-lineage-mismatch'));
      expect(result.current.providerPool?.canFollowListedChange('draft.md')).toBe(true);
      showWindow();
      expect(result.current.activeProvider).toBe(provider);

      const read = beginPageListRefresh();
      list(REPLACED);
      act(() => endPageListRefresh(read));
      expect(result.current.providerPool?.canFollowListedChange('draft.md')).toBe(true);
      await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
      expect(result.current.activePath).toBe('proposal.md');
    },
  );

  test('an open page that has its name back before the window returns stays as it is', async () => {
    const { result, clickDraft, serverOpens } = await listDraftPage();
    clickDraft('Files');
    serverOpens('old');
    const provider = result.current.activeProvider;
    const { showWindow } = hideWindow();
    act(() => provider?.permissionDeniedHandler('doc-lineage-mismatch'));
    act(() => provider && emitProviderEvent(provider, 'synced', { state: true }));
    showWindow();
    expect(result.current.providerPool?.canFollowListedChange('draft.md')).toBe(true);
    expect(result.current.activeProvider).toBe(provider);
  });

  test.for([
    { page: 'in front', shown: 'on screen', way: 'the list', html: '<p>Words of old</p>' },
    { page: 'in front', shown: 'not drawn yet', way: 'the server', html: null },
    { page: 'in front', shown: 'in a pane out of sight', way: 'the list', html: null },
    { page: 'behind', shown: 'hidden', way: 'the list', html: null },
    { page: 'behind', shown: 'hidden', way: 'the server', html: null },
  ])(
    'a page $page, $shown, keeps its cursor when $way gives it a new name, and only one on screen has a picture meanwhile',
    async ({ page, shown, way, html }) => {
      const { result, list, clickDraft, serverOpens } = await listDraftPage();
      clickDraft('Files');
      serverOpens('old');
      const provider = result.current.activeProvider;
      if (provider === null) throw new Error('Expected an open page');
      onTestFinished(() => {
        __resetCacheForTests();
        __resetRenameSnapshotStore();
      });
      const container = document.createElement('div');
      container.hidden = shown === 'hidden';
      if (shown === 'in a pane out of sight') container.style.visibility = 'hidden';
      if (shown !== 'not drawn yet') document.body.append(container);
      onTestFinished(() => container.remove());
      const { editor } = mountTiptapEditor({
        documentPath: 'draft.md',
        container,
        factory: (element) => ({
          editor: new Editor({ element, extensions: [StarterKit], content: '<p>Words of old</p>' }),
          ydoc: provider.document,
          ytext: provider.document.getText('source'),
          provider,
        }),
      });
      editor.commands.setTextSelection(6);
      const readingPlace = { offset: 300, mode: 'wysiwyg', fraction: 0.1 } as const;
      rememberDocScrollState('draft.md', readingPlace);
      onTestFinished(() => forgetDocScrollState('proposal.md'));
      if (page === 'behind') {
        act(() => result.current.pinTab('draft.md'));
        act(() => result.current.openDocument('notes.md'));
      }

      if (way === 'the list') list({ ...REPLACED, 'notes.md': 'notes' });
      else act(() => provider.permissionDeniedHandler('rename-redirect:proposal.md'));
      await waitFor(() => expect(result.current.openTabs[0]).toBe('proposal.md'));
      expect(peekRenameSnapshot('proposal.md')).toMatchObject({
        html,
        selection: { type: 'text', anchor: 6, head: 6 },
      });
      expect(getDocScrollState('proposal.md')).toEqual(readingPlace);
    },
  );

  test.for(['before', 'after'])(
    'what somebody types while the list gives an open page its new name goes on in that page when the cursor came into it %s the list',
    async (when) => {
      const { result, list, clickDraft, serverOpens } = await listDraftPage();
      clickDraft('Files');
      serverOpens('old');
      const { view } = openPageOnScreen('draft.md');
      if (when === 'before') view.focus();
      else {
        view.dom.blur();
        const read = indexedDB.databases.bind(indexedDB);
        const storage = vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
          const names = await read();
          view.focus();
          return names;
        });
        onTestFinished(() => storage.mockRestore());
      }
      list(REPLACED);
      await waitFor(() => expect(getRenameFocusTarget()).toBe('proposal.md'));
      await userEvent.keyboard('noon');

      await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
      expect(openPageOnScreen('proposal.md').getText()).toBe('noon');
    },
  );

  test('the page that has the name now replaces an open one when the window comes back and no list is owed', async () => {
    const { result, clickDraft, serverOpens } = await listDraftPage();
    clickDraft('Files');
    serverOpens('old');
    const provider = result.current.activeProvider;
    const { showWindow } = hideWindow();
    act(() => provider?.permissionDeniedHandler('doc-lineage-mismatch'));
    expect(result.current.activeProvider).toBe(provider);
    showWindow();
    await waitFor(() => expect(result.current.activeProvider ?? provider).not.toBe(provider));
    expect(result.current.openTabs).toEqual(['draft.md']);
  });

  test.for([
    { puts: 'never', front: 'draft.md', tabs: ['proposal.md', 'notes.md', 'draft.md'] },
    { puts: 'at once', front: 'proposal.md', tabs: ['proposal.md', 'notes.md'] },
    { puts: 'after the list is read', front: 'proposal.md', tabs: ['proposal.md', 'notes.md'] },
  ])(
    'while the list is being read again, somebody who clicks the row of a page that is open under its old name and puts the cursor into it $puts has $front in front',
    async ({ puts, front, tabs }) => {
      const { result, list, clickDraft, serverOpens } = await listDraftPage();
      clickDraft('Files');
      serverOpens('old');
      act(() => result.current.pinTab('draft.md'));
      act(() => result.current.openDocument('notes.md'));

      const earlier = beginPageListRefresh();
      schedulePageListRefresh();
      clickDraft('Files');
      expect(result.current.activePath).toBe('draft.md');
      const { view } = openPageOnScreen('draft.md');
      if (puts === 'at once') view.focus();
      else view.dom.blur();
      const { syncAgain } = list({ 'draft.md': 'old', 'notes.md': 'notes' });
      endPageListRefresh(earlier);

      beginPageListRefresh();
      syncAgain();
      list({ ...REPLACED, 'notes.md': 'notes' });
      if (puts === 'after the list is read') view.focus();
      await waitFor(() => expect(result.current.openTabs).toEqual(tabs));
      expect(result.current.activePath).toBe(front);
    },
  );

  test.for([
    { opened: 'by a click while the list is being read again', settle: () => {} },
    {
      opened: 'before, when the list cannot be read',
      settle: (attempt: number) => endPageListRefresh(attempt),
    },
  ])(
    'the page that has the name now replaces one that was opened $opened',
    async ({ opened, settle }) => {
      const { result, clickDraft, serverOpens } = await listDraftPage();
      const clicksFirst = opened.startsWith('before');
      if (clicksFirst) {
        clickDraft('Files');
        serverOpens('old');
      }
      const attempt = beginPageListRefresh();
      if (!clicksFirst) clickDraft('Files');
      const provider = result.current.activeProvider;
      act(() => provider?.permissionDeniedHandler('doc-lineage-mismatch'));
      act(() => settle(attempt));
      await waitFor(() => expect(result.current.activeProvider ?? provider).not.toBe(provider));
      expect(result.current.openTabs).toEqual(['draft.md']);
    },
  );

  test('a page that somebody renames while the list is being read again keeps its tab', async () => {
    const { result, list, clickDraft } = await listDraftPage();
    beginPageListRefresh();
    clickDraft('Files');
    act(() => result.current.remapTabIds((tab) => (tab === 'draft.md' ? 'final.md' : tab)));
    list({ 'proposal.md': 'old', 'final.md': 'new' });
    expect(result.current.openTabs).toEqual(['final.md']);
  });

  test.for([
    { change: 'the rename', listed: { 'draft.md': 'old' } },
    { change: 'the opened page was made', listed: { 'proposal.md': 'old' } },
  ])('a list from before $change leaves the tab of the opened page open', async ({ listed }) => {
    const { result, list, clickDraft, serverOpens } = await listDraftPage();
    beginPageListRefresh();
    clickDraft('Files');
    serverOpens('new');
    list(listed);
    expect(result.current.openTabs).toEqual(['draft.md']);
    list(REPLACED);
    expect(result.current.openTabs).toEqual(['draft.md']);
    list({ 'archive.md': 'new', 'draft.md': 'third' });
    await waitFor(() => expect(result.current.openTabs).toEqual(['archive.md']));
  });

  test('while the list is being read again, a click on a page that was only renamed leads to it', async () => {
    const { result, list, clickDraft, serverMovesDraft } = await listDraftPage();
    beginPageListRefresh();
    clickDraft('Files');
    list({ 'proposal.md': 'old' });
    expect(result.current.openTabs).toEqual(['draft.md']);
    serverMovesDraft();
    await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
  });

  test.for([
    {
      fate: 'another took its name',
      now: REPLACED,
      opens: 'draft.md',
      tabs: ['proposal.md', 'notes.md', 'draft.md'],
    },
    {
      fate: 'nobody took its name',
      now: { 'proposal.md': 'old' },
      opens: 'proposal.md',
      tabs: ['proposal.md', 'notes.md'],
    },
    {
      fate: 'it is not listed anywhere',
      now: {},
      opens: 'notes.md',
      tabs: ['proposal.md', 'notes.md'],
    },
  ])(
    'a click on the old row of a renamed page that is open in another tab opens $opens when $fate',
    async ({ now, opens, tabs }) => {
      const { result, list, clickDraft, serverMovesDraft } = await listDraftPage();
      clickDraft('Files');
      serverMovesDraft();
      await waitFor(() => expect(result.current.openTabs).toEqual(['proposal.md']));
      act(() => result.current.pinTab('proposal.md'));
      act(() => result.current.openDocument('notes.md'));

      beginPageListRefresh();
      clickDraft('Files');
      expect(result.current.activePath).toBe('notes.md');
      list({ ...now, 'notes.md': 'notes' });
      expect(result.current.activePath).toBe(opens);
      expect(result.current.openTabs).toEqual(tabs);
      list({ ...REPLACED, 'notes.md': 'notes' });
      expect(result.current.activePath).toBe(opens);
      expect(result.current.openTabs).toEqual(tabs);
    },
  );

  test('a row in Files that is older than the list opens the page that has its name', async () => {
    const { result, list, clickDraft } = await listDraftPage();
    list(REPLACED);
    clickDraft('Files');
    expect(result.current.activePath).toBe('draft.md');
    list(REPLACED);
    expect(result.current.openTabs).toEqual(['draft.md']);
    expect(result.current.activePath).toBe('draft.md');
  });

  test('hovering a Files row whose page is already open under its new name opens nothing', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.syncOpenTabsWithKnownTargets({
        pages: new Set(['plan.md']),
        folderPaths: new Set(),
        assetPaths: new Set(),
        index: documentIndexOf(
          new Set([storedDocumentPath('plan.md')]),
          true,
          listedTabItems([
            { kind: 'document', documentPath: 'plan.md', docId: 'listed', path: 'plan.md' },
          ]),
        ),
      }),
    );
    act(() =>
      result.current.openTarget(docNavigationTarget('plan.md', 'plain'), { itemId: 'listed' }),
    );
    act(() => result.current.activeProvider?.permissionDeniedHandler('rename-redirect:roadmap.md'));
    await waitFor(() => expect(result.current.activeTabId).toBe(docTabId('roadmap.md')));

    act(() => {
      result.current.prewarm('plan.md');
    });
    expect(window.__providerPool?.peek('plan.md')).toBeNull();
    expect(window.__providerPool?.peek('roadmap.md')).not.toBeNull();
  });

  test.each(['the first list', 'the server redirect'])(
    'typing continues on a restored page when %s gives it a new name',
    async (answer) => {
      const key = tabItemKey('draft.md', 'old');
      window.localStorage.setItem(
        TAB_SESSION_NAME,
        JSON.stringify({
          ...persistedTabSession([key], [], key, null),
          tabAddresses: { [key]: 'draft.md' },
        }),
      );
      const { result } = await renderTabs();
      const provider = result.current.activeProvider;
      if (!provider) throw new Error('Expected the saved page to open');
      provider.document.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'old');
      const editor = openPageOnScreen('draft.md');
      const moved = 'proposal.md';
      if (answer === 'the first list') {
        editor.view.focus();
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set([moved]),
            folderPaths: new Set(),
            assetPaths: new Set(),
            index: documentIndexOf(
              new Set([storedDocumentPath(moved)]),
              true,
              listedTabItems([
                { kind: 'document', documentPath: moved, path: moved, docId: 'old' },
              ]),
            ),
          }),
        );
      } else {
        act(() => provider.permissionDeniedHandler(`rename-redirect:${moved}`));
        editor.view.focus();
      }

      await waitFor(() => expect(result.current.openTabs).toEqual([moved]));
      await userEvent.keyboard('noon');
      expect(openPageOnScreen(moved).getText()).toBe('noon');
    },
  );

  test('the first listing waits for a background editor opened from the sidebar to receive its move redirect', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() =>
      result.current.openTarget(
        { kind: 'doc', documentPath: 'notes', target: 'notes' },
        { itemId: 'first' },
      ),
    );
    act(() =>
      result.current.openTarget(
        { kind: 'folder', folderPath: 'folder', target: 'folder' },
        { itemId: 'second' },
      ),
    );
    const targets = {
      pages: new Set(['moved']),
      assetPaths: new Set<string>(),
      folderPaths: new Set(['folder']),
      index: documentIndexOf(
        new Set(),
        true,
        listedTabItems([
          { kind: 'document', documentPath: 'moved', docId: 'first', path: 'moved.md' },
          { kind: 'folder', path: 'folder', folderId: 'second' },
        ]),
      ),
    };
    act(() => result.current.syncOpenTabsWithKnownTargets(targets));
    expect(result.current.openTabs).toContain('notes');
    act(() =>
      result.current.syncOpenTabsWithKnownTargets({
        ...targets,
        pages: new Set(['moved', 'another']),
      }),
    );
    expect(result.current.openTabs).toContain('notes');
  });

  test.each(['archive', 'docs'])(
    'a sidebar click on %s during a move keeps the pin and tab identity on the original folder',
    async (selected) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      function sync(paths: string[]) {
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(),
            assetPaths: new Set(),
            folderPaths: new Set(paths),
            index: documentIndexOf(
              new Set(),
              true,
              listedTabItems(paths.map((path, i) => ({ kind: 'folder', path, folderId: `f${i}` }))),
            ),
          }),
        );
      }
      sync(['docs']);
      act(() =>
        result.current.openTarget(
          { kind: 'folder', target: 'docs', folderPath: 'docs' },
          { itemId: 'f0' },
        ),
      );
      act(() => result.current.pinTab(folderTabId('docs')));
      const firstMount = result.current.tabMountKeys?.get(folderTabId('docs'));
      act(() =>
        result.current.openTarget(
          { kind: 'folder', target: selected, folderPath: selected },
          { itemId: selected === 'docs' ? 'f1' : 'f0' },
        ),
      );
      expect(new Set(result.current.tabMountKeys?.values()).size).toBe(
        result.current.openTabs.length,
      );
      sync(['archive', 'docs']);
      expect(result.current.pinnedTabIds).toEqual([folderTabId('archive')]);
      expect(result.current.tabMountKeys?.get(folderTabId('archive'))).toBe(firstMount);
      expect(result.current.activeTabId).toBe(folderTabId(selected));
      expect(result.current.openTabs).toEqual(
        selected === 'docs'
          ? [folderTabId('archive'), folderTabId('docs')]
          : [folderTabId('archive')],
      );
    },
  );

  describe('a sidebar click on a reused folder path while the original folder moves', () => {
    async function renderMovingFolder() {
      mockCollabUrl = 'ws://localhost:1/collab';
      const rendered = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      const { result } = rendered;
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      const sync = (paths: string[]) =>
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(['other']),
            assetPaths: new Set(),
            folderPaths: new Set(paths),
            index: documentIndexOf(
              new Set(),
              true,
              listedTabItems(paths.map((path, i) => ({ kind: 'folder', path, folderId: `f${i}` }))),
            ),
          }),
        );
      sync(['docs']);
      act(() =>
        result.current.openTarget(
          { kind: 'folder', target: 'docs', folderPath: 'docs' },
          { itemId: 'f0' },
        ),
      );
      act(() => result.current.pinTab(folderTabId('docs')));
      return { result, sync };
    }
    const replacement = { kind: 'folder', target: 'docs', folderPath: 'docs' } as const;

    test('opens the replacement once a later listing confirms it, even when that listing moves no tab', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      sync(['archive']);
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([folderTabId('archive'), folderTabId('docs')]);
      expect(result.current.pinnedTabIds).toEqual([folderTabId('archive')]);
    });

    test('the list that stood when one clicked does not settle the click', async () => {
      const { result, sync } = await renderMovingFolder();
      const index = documentIndexOf(
        new Set(),
        true,
        listedTabItems([{ kind: 'folder', path: 'docs', folderId: 'f0' }]),
      );
      const show = (pages: string[]) =>
        act(() =>
          result.current.syncOpenTabsWithKnownTargets({
            pages: new Set(pages),
            assetPaths: new Set(),
            folderPaths: new Set(['docs']),
            index,
          }),
        );
      show(['other']);
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      show(['other', 'just made']);
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([folderTabId('archive'), folderTabId('docs')]);
    });

    test('reopening the clicked address from the URL does not supersede the click', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() => result.current.openDocument('other'));
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      act(() => result.current.openTargetTransition(replacement, { preserveActiveTarget: true }));
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([
        folderTabId('archive'),
        'other',
        folderTabId('docs'),
      ]);
    });

    test('a later navigation supersedes the click while it waits for its listing', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() => result.current.openTarget(replacement, { itemId: 'f1' }));
      act(() => result.current.openDocument('other'));
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe('other');
      expect(result.current.openTabs).toEqual([folderTabId('archive'), 'other']);
    });

    test('opens the replacement as a preview when the click asked for one', async () => {
      const { result, sync } = await renderMovingFolder();
      act(() =>
        result.current.openTarget(
          { kind: 'doc', documentPath: 'other', target: 'other' },
          { disposition: 'preview' },
        ),
      );
      act(() =>
        result.current.openTarget(replacement, {
          itemId: 'f1',
          disposition: 'preview',
          consumeActiveNewTab: true,
        }),
      );
      sync(['archive', 'docs']);
      expect(result.current.activeTabId).toBe(folderTabId('docs'));
      expect(result.current.openTabs).toEqual([folderTabId('archive'), folderTabId('docs')]);
      expect(result.current.workspace.panes.map((pane) => pane.previewTabId)).toEqual([
        folderTabId('docs'),
      ]);
    });
  });

  test('when a deleted image is replaced, the URL follows focus to the remaining folder tab', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    window.location.hash = hashFromAssetPath('logo.png');
    const original = [folderTabId('docs'), assetTabId('logo.png')];
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify(persistedTabSession(original, [], original[1], null)),
    );
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    for (const id of ['one', 'two'])
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(),
          folderPaths: new Set(['docs']),
          assetPaths: new Set(['logo.png']),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems([
              { kind: 'folder', path: 'docs', folderId: 'folder' },
              { kind: 'asset', path: 'logo.png', assetId: id },
            ]),
          ),
        }),
      );
    expect(result.current.activeTabId).toBe(original[0]);
    expect(window.location.hash).toBe(hashFromFolderPath('docs'));
  });

  test('a delayed folder deletion leaves a replacement tab open after cleanup', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const folder = { kind: 'folder', folderPath: 'notes/old', target: 'notes/old' } as const;
    const tab = folderTabId(folder.folderPath);
    act(() => result.current.openTarget(folder, { itemId: 'before' }));
    const pool = result.current.providerPool;
    if (!pool) throw new Error('Expected a pool');
    const clear = Promise.withResolvers<void>();
    vi.spyOn(pool, 'closeAndClearPersistence').mockReturnValueOnce(clear.promise);
    const deletion = result.current.reconcileLocalRemoval({
      tabMountKeys: result.current.tabMountKeys,
      tabIdsToClose: [tab],
      documentPathsToClear: ['notes/closed'],
    });
    act(() => result.current.closeTab(tab));
    act(() => result.current.openTarget(folder, { itemId: 'after' }));
    await act(async () => {
      clear.resolve();
      await deletion;
    });
    expect(result.current.openTabs).toContain(tab);
    expect(result.current.activeTabId).toBe(tab);
  });

  test('a delayed page deletion keeps a different page opened at its path and closes the deleted page opened meanwhile', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const page = (documentPath: string) =>
      ({ kind: 'doc', documentPath, target: documentPath }) as const;
    act(() => result.current.openTarget(page('notes/replaced'), { itemId: 'deleted' }));
    const tabMountKeys = result.current.tabMountKeys;
    act(() => result.current.closeTab('notes/replaced'));
    act(() => result.current.openTarget(page('notes/replaced'), { itemId: 'replacement' }));
    act(() => result.current.openTarget(page('notes/reopened'), { itemId: 'reopened' }));
    const pool = result.current.providerPool;
    if (!pool) throw new Error('Expected a pool');
    const replacement = pool.entries.get('notes/replaced');
    expect(replacement).toBeDefined();
    const clear = vi.spyOn(pool, 'closeAndClearPersistence');
    await act(() =>
      result.current.reconcileLocalRemoval({
        tabMountKeys,
        itemKeys: new Map([
          ['notes/replaced', tabItemKey('notes/replaced', 'deleted')],
          ['notes/reopened', tabItemKey('notes/reopened', 'reopened')],
        ]),
        tabIdsToClose: ['notes/replaced', 'notes/reopened'],
        documentPathsToClear: ['notes/replaced', 'notes/reopened'],
      }),
    );
    expect(clear.mock.calls.map(([documentPath]) => documentPath)).toEqual(['notes/reopened']);
    expect(pool.entries.get('notes/replaced')).toBe(replacement);
    expect(result.current.openTabs).toEqual(['notes/replaced']);
  });

  test('open folder and asset tabs follow their IDs when their old paths are reused', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const original = [folderTabId('docs'), assetTabId('docs/art.png')];
    window.localStorage.setItem(
      TAB_SESSION_NAME,
      JSON.stringify(persistedTabSession(original, [], original[1], null)),
    );
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    function sync(paths: string[]) {
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(),
          folderPaths: new Set(paths),
          assetPaths: new Set(paths.map((path) => `${path}/art.png`)),
          index: documentIndexOf(
            new Set(),
            true,
            listedTabItems(
              paths.flatMap((path, i) => [
                { kind: 'folder', path, folderId: `f${i}` },
                { kind: 'asset', path: `${path}/art.png`, assetId: `a${i}` },
              ]),
            ),
          ),
        }),
      );
    }
    sync(['docs']);
    sync(['moved', 'docs']);
    expect(result.current.openTabs).toEqual([folderTabId('moved'), assetTabId('moved/art.png')]);
    expect(result.current.activeTabId).toBe(assetTabId('moved/art.png'));
    sync([]);
    expect(result.current.openTabs).toEqual([]);
  });

  test.each(['opened just now', 'restored'])(
    'an empty listing keeps the folder on screen and closes another, when both were %s',
    async (when) => {
      const folder = (path: string) =>
        ({ kind: 'folder', target: path, folderPath: path }) as const;
      if (when === 'restored')
        window.localStorage.setItem(
          TAB_SESSION_NAME,
          JSON.stringify(
            persistedTabSession(
              [folderTabId('old'), folderTabId('notes')],
              [],
              folderTabId('notes'),
              null,
            ),
          ),
        );
      const { result, sync } = await renderTabs();
      if (when === 'opened just now') {
        act(() => result.current.openTarget(folder('old')));
        act(() => result.current.openTarget(folder('notes')));
      }
      expect(result.current.openTabs).toEqual([folderTabId('old'), folderTabId('notes')]);
      sync({});
      expect(result.current.openTabs).toEqual([folderTabId('notes')]);
    },
  );

  test('a renamed folder keeps its place, stays in front, and outlives a listing read before the rename', async () => {
    const { result, sync } = await renderTabs();
    for (const path of ['notes', 'other', 'notes'])
      act(() => result.current.openTarget({ kind: 'folder', target: path, folderPath: path }));
    await act(() =>
      result.current.reconcileLocalRename({
        renamed: [],
        renamedFolders: [{ fromPath: 'notes', toPath: 'renamed' }],
      }),
    );
    expect(result.current.visibleTabIds).toEqual([folderTabId('renamed'), folderTabId('other')]);
    expect(result.current.activeTabId).toBe(folderTabId('renamed'));
    sync({});
    expect(result.current.openTabs).toEqual([folderTabId('renamed')]);
  });

  test('a file tab the listing knows as a document becomes that document, in its place and still in front', async () => {
    const { result, sync } = await renderTabs();
    const file = (path: string) =>
      ({ kind: 'asset', target: path, assetPath: path, mediaKind: 'text' }) as const;
    act(() => result.current.openTarget(file('behind.json')));
    act(() => result.current.openTarget(file('config.json')));
    act(() => result.current.openTarget({ ...LOGO, mediaKind: 'image' }));
    act(() => result.current.openTarget(file('config.json')));
    sync({ pages: ['behind.json', 'config.json'], assetPaths: ['logo.png'] });

    const order = [docTabId('behind.json'), docTabId('config.json'), assetTabId('logo.png')];
    expect(result.current.openTabs).toEqual(order);
    expect(result.current.visibleTabIds).toEqual(order);
    expect(result.current.activeTarget).toMatchObject({
      kind: 'doc',
      documentPath: 'config.json',
    });
    expect(window.location.hash).toBe('#/config.json');
  });

  test('a file tab whose document is already open hands it the focus and the address', async () => {
    const { result, sync } = await renderTabs();
    const file = { kind: 'asset', target: 'config.json', assetPath: 'config.json' } as const;
    act(() => result.current.openTarget({ ...LOGO, mediaKind: 'image' }));
    act(() =>
      result.current.openTarget({
        kind: 'doc',
        target: 'config.json',
        documentPath: 'config.json',
      }),
    );
    act(() => result.current.openTarget({ ...file, mediaKind: 'text' }));
    expect(result.current.activeTabId).toBe(assetTabId('config.json'));
    sync({ pages: ['config.json'], assetPaths: ['logo.png'] });

    expect(result.current.openTabs).toEqual([assetTabId('logo.png'), docTabId('config.json')]);
    expect(result.current.activeTabId).toBe(docTabId('config.json'));
    expect(result.current.activeTarget).toMatchObject({
      kind: 'doc',
      documentPath: 'config.json',
    });
    expect(window.location.hash).toBe('#/config.json');
  });

  test('a sync against transiently-empty pages keeps the hash-targeted doc (no empty-state splash)', async () => {
    seedColdStartSession();
    window.location.hash = '#/event_watcher.md';
    render(<ColdStartSyncHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('open-tabs').textContent).toBe(COLD_START_DOC);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Sync empty pages' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(COLD_START_DOC);
    expect(window.location.hash).toBe('#/event_watcher.md');
  });
});

describe('DocumentContext when a change moves the tab in front', () => {
  afterEach(() => {
    cleanup();
    clearRenameFocusIdentity();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  async function openPageThenFolder(front: 'page' | 'folder') {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    const openPage = () => result.current.openTarget(docNavigationTarget('plan.md', 'plain'));
    const openFolder = () =>
      result.current.openTarget({ kind: 'folder', target: 'team', folderPath: 'team' });
    act(front === 'page' ? openFolder : openPage);
    act(front === 'page' ? openPage : openFolder);
    expect(result.current.isAutomaticSidebarActivation).toBe(false);
    return result;
  }

  test.each([
    { deleted: 'a page in another tab', waits: true },
    { deleted: 'the page in front', waits: false },
  ])(
    'typing waits for a page being made after somebody else deletes $deleted: $waits',
    async ({ deleted, waits }) => {
      const { fakeCollabSockets } = await import('@/lib/fake-collab-socket.test-helper');
      vi.stubGlobal('WebSocket', fakeCollabSockets().Socket);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const result = await openPageThenFolder('page');
      const open = result.current.activeProvider;
      if (!open) throw new Error('Expected an open page');
      await expect.poll(() => open.isAttached).toBe(true);
      if (deleted === 'a page in another tab')
        act(() =>
          result.current.openTarget({ kind: 'folder', target: 'team', folderPath: 'team' }),
        );
      beginCreatedFileFocus('New.md');

      act(() => open.permissionDeniedHandler('doc-deleted'));
      await expect.poll(() => result.current.openTabs).not.toContain('plan.md');

      await expect.poll(isPageTakingTyping).toBe(waits);
    },
  );

  test.each(['restored', 'still gone'])(
    'a second open while deletion clears finds the page %s and the next open can sync',
    async (state) => {
      const { syncPromise } = await import('./sync-promise');
      const { fakeCollabSockets } = await import('@/lib/fake-collab-socket.test-helper');
      vi.stubGlobal('WebSocket', fakeCollabSockets().Socket);
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const result = await openPageThenFolder('page');
      const pool = result.current.providerPool;
      const first = result.current.activeProvider;
      if (!pool || !first) throw new Error('Expected an open page');
      const evicted = Promise.withResolvers<void>();
      const stop = pool.onEvict((name) => {
        if (name === 'plan.md') evicted.resolve();
      });
      onTestFinished(stop);
      const clearing = vi.spyOn(pool, 'closeAndClearPersistence');
      onTestFinished(() => clearing.mockRestore());
      await expect.poll(() => first.isAttached).toBe(true);
      const firstAnswer = syncPromise('plan.md', first);
      const firstRejection = expect(firstAnswer).rejects.toThrow('Document not found');
      await act(async () => {
        first.permissionDeniedHandler('doc-deleted');
        await evicted.promise;
        result.current.openDocument('plan.md');
        const second = pool.getActive()?.provider;
        if (!second || second === first) throw new Error('Expected a second open while clearing');
        await Promise.resolve();
        expect(second.isAttached).toBe(true);
        const secondAnswer = syncPromise('plan.md', second);
        if (state === 'restored') {
          second.synced = true;
          await secondAnswer;
        } else {
          second.permissionDeniedHandler('doc-deleted');
          await expect(secondAnswer).rejects.toThrow('Document not found');
        }
        await Promise.all(clearing.mock.results.map((result) => result.value));
      });
      await firstRejection;
      if (state === 'restored') {
        expect(result.current.activePath).toBe('plan.md');
        expect(result.current.activeProvider?.synced).toBe(true);
        return;
      }
      expect(result.current.openTabs).not.toContain('plan.md');
      act(() => result.current.openDocument('plan.md'));
      const restored = result.current.activeProvider;
      if (!restored) throw new Error('Expected the restored page to open');
      await expect.poll(() => restored.isAttached).toBe(true);
      const answer = syncPromise('plan.md', restored);
      restored.synced = true;
      await expect(answer).resolves.toBeUndefined();
    },
  );

  test.each([
    { change: 'deleted', by: 'someone else', automatic: true },
    { change: 'deleted', by: 'this person', automatic: false },
    { change: 'renamed', by: 'someone else', automatic: true },
    { change: 'renamed', by: 'this person', automatic: false },
  ])(
    'a page $change by $by counts as an automatic choice for Files: $automatic',
    async ({ change, by, automatic }) => {
      const result = await openPageThenFolder('page');
      if (by === 'this person') {
        if (change === 'renamed') beginExplicitRenameFocus('plan.md');
        else {
          const trash = Promise.withResolvers<[]>();
          trackTrash([{ kind: 'file', path: 'plan.md' }], trash.promise);
          onTestFinished(() => trash.resolve([]));
        }
      }
      act(() =>
        result.current.activeProvider?.permissionDeniedHandler(
          change === 'renamed' ? 'rename-redirect:roadmap.md' : 'doc-deleted',
        ),
      );

      const next = change === 'renamed' ? docTabId('roadmap.md') : folderTabId('team');
      await waitFor(() => expect(result.current.activeTabId).toBe(next));
      expect(result.current.isAutomaticSidebarActivation).toBe(automatic);
    },
  );

  test.each(['guide.md', 'examples/start.md', 'references/guide.md'])(
    'a skill file removed elsewhere closes without a page notice for %s',
    async (file) => {
      renderWithI18n(<BaseToaster />);
      const result = await openPageThenFolder('page');
      const path = `.agents/skills/travel/${file}`;
      act(() => result.current.openTarget(docNavigationTarget(path, 'studio')));
      expect(result.current.activePath).toBe(path);
      act(() => result.current.activeProvider?.permissionDeniedHandler('doc-deleted'));
      await waitFor(() => expect(result.current.openTabs).not.toContain(path));
      expect(await noticeTitlesUntilNow()).toEqual([]);
    },
  );

  test('with keyboard focus on its own row in Files, a page renamed by someone else takes that focus along', async () => {
    const row = document.body.appendChild(document.createElement('button'));
    row.dataset.itemPath = 'plan.md';
    onTestFinished(() => row.remove());
    const result = await openPageThenFolder('page');
    row.focus();
    act(() => result.current.activeProvider?.permissionDeniedHandler('rename-redirect:roadmap.md'));

    await waitFor(() => expect(result.current.activeTabId).toBe(docTabId('roadmap.md')));
    expect(result.current.isAutomaticSidebarActivation).toBe(false);
  });

  test('a folder that a new listing has under another name counts as an automatic choice for Files', async () => {
    const result = await openPageThenFolder('folder');
    const list = (folder: string) =>
      act(() =>
        result.current.syncOpenTabsWithKnownTargets({
          pages: new Set(['plan.md']),
          assetPaths: new Set(),
          folderPaths: new Set([folder]),
          index: documentIndexOf(
            new Set([storedDocumentPath('plan.md')]),
            true,
            listedTabItems([
              { kind: 'document', documentPath: 'plan.md', docId: 'page', path: 'plan.md' },
              { kind: 'folder', path: folder, folderId: 'folder' },
            ]),
          ),
        }),
      );
    list('team');
    expect(result.current.isAutomaticSidebarActivation).toBe(false);
    list('crew');

    expect(result.current.activeTabId).toBe(folderTabId('crew'));
    expect(result.current.isAutomaticSidebarActivation).toBe(true);
  });
});

describe('DocumentContext in a window with one file', () => {
  afterEach(() => {
    cleanup();
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    Reflect.deleteProperty(window, 'okDesktop');
    __resetNoteWindowDeletedForTests();
    __resetPageListCacheForTests();
    window.localStorage.clear();
    window.location.hash = '';
  });

  test.each([
    { windowKind: 'lone-file', destination: 'todo.md' },
    { windowKind: 'note', destination: 'todo.md' },
    { windowKind: 'note', destination: 'calendar.md' },
  ])('$windowKind keeps $destination on restore', async ({ windowKind, destination }) => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind, config: {} },
    });
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn<typeof fetch>(() => Promise.reject(new Error('unexpected fetch')));
    const list = (paths: string[], refreshAttempt: number) =>
      act(() =>
        setPageListCache(
          { pages: new Set(paths), folderPaths: new Set(), pagesBySlug: new Map() },
          [refreshAttempt],
        ),
      );
    const { result } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    window.location.hash = '#/todo.md';
    act(() => result.current.openTarget(docNavigationTarget('todo.md', 'plain')));

    renderWithI18n(<BaseToaster />);
    const readBeforeRemoval = beginPageListRefresh();
    act(() => result.current.activeProvider?.permissionDeniedHandler('doc-deleted'));
    await waitFor(() => expect(getNoteWindowDeletedDoc()).toBe('todo.md'));
    expect(window.location.hash).toBe(windowKind === 'note' ? '#/todo.md' : '');
    expect(result.current.openTabs).toEqual([]);

    expect(await noticeTitlesUntilNow()).toEqual([]);
    list(['todo.md'], readBeforeRemoval);
    list([], beginPageListRefresh());
    expect(getNoteWindowDeletedDoc()).toBe('todo.md');
    expect(result.current.openTabs).toEqual([]);

    if (destination !== 'todo.md') {
      act(() => {
        pushRoute('#/calendar.md');
        result.current.openTarget(docNavigationTarget(destination, 'plain'));
      });
      expect(result.current.activeTabId).toBe(docTabId(destination));
    }
    list(['todo.md', 'calendar.md'], beginPageListRefresh());
    expect(getNoteWindowDeletedDoc()).toBeNull();
    expect(result.current.activeTabId).toBe(docTabId(destination));
    expect(window.location.hash).toBe(`#/${destination}`);
    act(() => pushRoute('#/todo.md'));
    expect(getNoteWindowDeletedDoc()).toBeNull();
  });
});

describe('DocumentContext repeat-crash recovery notice', () => {
  const RECOVERY_NOTICE = /last open document couldn't be restored/i;

  afterEach(() => {
    cleanup();
    delete window.okDesktop;
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
    resetTabSessionRestoreSuppression();
    consumeHashNavigationSuppression();
  });

  function renderWithToaster() {
    renderWithI18n(
      <>
        <BaseToaster />
        <DocumentProvider>
          <PaneWorkspaceHarness />
        </DocumentProvider>
      </>,
    );
  }

  test('tells the user the last document could not be restored when a repeat crash suppresses the bridge session', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    renderWithToaster();

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    expect(screen.getByTestId('active-pane-tab').textContent).toBe('');
    await screen.findByText(RECOVERY_NOTICE);
  });

  test('shows no notice when the bridge session restores normally', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;

    renderWithToaster();

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    });
    expect(screen.queryByText(RECOVERY_NOTICE)).toBeNull();
  });
});

describe('DocumentContext tab restore', () => {
  afterEach(() => {
    cleanup();
    delete window.okDesktop;
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
    resetTabSessionRestoreSuppression();
    consumeHashNavigationSuppression();
  });

  test('suppresses the synchronous web session restore after a repeat app-shell crash', () => {
    seedActiveOtherTabSession();
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    render(<CloseActiveHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('active-tab').textContent).toBe('');
    expect(screen.getByTestId('open-tabs').textContent).toBe('');
  });

  test('opening a tab after a suppressed web recovery does not overwrite the stored session', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    seedTabSession();
    const storageKey = TAB_SESSION_NAME;
    const storedBefore = window.localStorage.getItem(storageKey);
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open existing third' }));

    await waitFor(() => {
      expect(screen.getByTestId('pane-tabs').textContent).toContain(THIRD_TAB_ID);
    });
    const storedAfter = window.localStorage.getItem(storageKey);
    expect(storedAfter).toBe(storedBefore);
    const parsed = JSON.parse(storedAfter ?? '{}');
    expect(parsed.panes[0].openTabs).toEqual([PINNED_TAB_ID, OTHER_TAB_ID]);
    expect(parsed.panes[0].pinnedTabIds).toEqual([PINNED_TAB_ID]);
  });

  test('a tab restored on this computer behind open brain settings leaves them open in one history entry, and Back closes them', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    const original = window.location.href;
    onTestFinished(() => window.history.replaceState(null, '', original));
    const { pathname } = window.location;
    window.history.pushState({}, '', `${pathname}?settings=preferences`);
    listDocuments([OTHER_TAB_ID]);
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      expect(window.location.hash).not.toBe('');
    });
    expect(window.location.search).toBe('?settings=preferences');

    window.history.back();

    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(window.location.pathname).toBe(pathname);
    expect(window.location.search).toBe('');
  });

  test('a later mount with no new crash trips restores the session the recovery suppressed', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    const stub = makeEditorBridgeStub(
      persistedTabSession(
        [OTHER_TAB_ID],
        [],
        OTHER_TAB_ID,
        new Date('2026-07-28T00:00:00.000Z').toISOString(),
      ),
    );
    window.okDesktop = stub.bridge;
    recordAppShellCrashTrip(new Error('same crash'));
    recordAppShellCrashTrip(new Error('same crash'));

    const first = render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(first.getByTestId('session-loaded').textContent).toBe('true');
    });
    expect(first.getByTestId('active-pane-tab').textContent).toBe('');
    first.unmount();

    const second = render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(second.getByTestId('session-loaded').textContent).toBe('true');
      expect(second.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    });
  });

  describe('while the window still connects, with the saved tabs already showing', () => {
    async function connectAfter(action: string) {
      seedActiveOtherTabSession();
      const view = render(<CloseActiveHarness />, { wrapper: ProviderHarness });
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
      await userEvent.setup().click(screen.getByRole('button', { name: action }));

      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
      view.rerender(<CloseActiveHarness />);
      await waitFor(() => expect(screen.getByTestId('session-loaded').textContent).toBe('true'));
    }

    test('a blank tab opened meanwhile stays in front', async () => {
      await connectAfter('Open new');
      expect(screen.getByTestId('open-tabs').textContent).toBe(`${PINNED_TAB_ID}|${OTHER_TAB_ID}`);
      expect(screen.getByTestId('active-new-tab').textContent).toBe('new-tab:1');
      expect(screen.getByTestId('active-tab').textContent).toBe('');
    });

    test('a tab closed meanwhile stays closed', async () => {
      await connectAfter('Close active');
      expect(screen.getByTestId('open-tabs').textContent).toBe(PINNED_TAB_ID);
    });
  });

  test.each([
    { hash: '#/photos/logo.png', tabId: assetTabId('photos/logo.png'), restore: 'initially' },
    { hash: '#/Project%20notes', tabId: folderTabId('Project notes'), restore: 'initially' },
    { hash: '#/photos/logo.png', tabId: assetTabId('photos/logo.png'), restore: 'on connection' },
    { hash: '#/Project%20notes', tabId: folderTabId('Project notes'), restore: 'on connection' },
  ])(
    'opening $hash keeps the matching tab restored $restore selected before the list arrives',
    async ({ hash, tabId, restore }) => {
      function saveTab() {
        window.localStorage.setItem(
          TAB_SESSION_NAME,
          JSON.stringify(persistedTabSession([tabId], [], tabId, null)),
        );
      }
      if (restore === 'initially') saveTab();
      window.location.hash = hash;
      const { result, rerender } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      if (restore === 'on connection') {
        saveTab();
        mockCollabUrl = 'ws://localhost:1/collab';
        rerender();
        await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      }
      expect(result.current.activeTabId).toBe(tabId);
    },
  );

  test.each([
    {
      hash: '#/First.md#heading',
      target: { kind: 'doc', target: 'First.md', documentPath: 'First.md' },
      tabId: docTabId('First.md'),
    },
    {
      hash: hashFromFolderPath('Project notes'),
      target: { kind: 'folder', target: 'Project notes', folderPath: 'Project notes' },
      tabId: folderTabId('Project notes'),
    },
    {
      hash: hashFromThreadId('thread-1'),
      target: { kind: 'doc', target: 'First.md', documentPath: 'First.md' },
      tabId: docTabId('First.md'),
    },
    {
      hash: '#/Slow.md',
      target: { kind: 'doc', target: 'First.md', documentPath: 'First.md' },
      tabId: docTabId('First.md'),
    },
  ] as const)(
    'opening $hash leaves the saved page unselected and unopened until $target.target opens, and Close Tab leaves the saved tabs',
    async ({ hash, target, tabId }) => {
      seedActiveOtherTabSession();
      window.location.hash = hash;
      const { result, rerender } = renderHook(useDocumentContext, { wrapper: ProviderHarness });
      const selection = () => result.current.panes.map((pane) => pane.activeTabId);
      const initial = selection();

      mockCollabUrl = 'ws://localhost:1/collab';
      rerender();
      await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
      const restored = selection();
      const opened = result.current.poolEntries.map((entry) => entry.documentPath);
      act(() => emitLocalMenuAction('close-active-tab-or-window'));
      const { openTabs } = result.current;
      const address = window.location.hash;

      listDocuments([PINNED_TAB_ID, OTHER_TAB_ID, 'First.md']);
      act(() =>
        result.current.openTargetTransition(target, {
          deliberate: false,
          preserveActiveTarget: true,
        }),
      );
      expect({ initial, restored, opened, openTabs, address, selected: selection() }).toEqual({
        initial: [null],
        restored: [null],
        opened: [],
        openTabs: [PINNED_TAB_ID, OTHER_TAB_ID],
        address: hash,
        selected: [tabId],
      });
    },
  );

  test('the page an address opens as the window starts joins the saved tabs as a preview, in front', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedActiveOtherTabSession();
    listDocuments([PINNED_TAB_ID, OTHER_TAB_ID, 'First.md']);
    window.location.hash = '#/First.md';
    const { result } = renderHook(
      () => {
        const context = useDocumentContext();
        const open = useEffectEvent(() =>
          context.openTargetTransition(
            { kind: 'doc', target: 'First.md', documentPath: 'First.md' },
            { disposition: 'preview' },
          ),
        );
        useEffect(() => open(), []);
        return context;
      },
      { wrapper: ProviderHarness },
    );

    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    expect(result.current.openTabs).toEqual([PINNED_TAB_ID, OTHER_TAB_ID, docTabId('First.md')]);
    expect(result.current.activeTabId).toBe(docTabId('First.md'));
    expect(result.current.workspace.panes.map((pane) => pane.previewTabId)).toEqual([
      docTabId('First.md'),
    ]);
  });

  test('a retained pane focus callback does not reopen the previous tab after root navigation', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as never;
    seedActiveOtherTabSession();
    let current: ReturnType<typeof useDocumentContext> | undefined;
    function NavigationHarness() {
      const context = useDocumentContext();
      useLayoutEffect(() => {
        current = context;
      });
      return <span data-testid="session-loaded">{String(context.tabSessionLoaded)}</span>;
    }
    render(<NavigationHarness />, { wrapper: ProviderHarness });
    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    const navigation = current;
    if (!navigation) throw new Error('Navigation context is missing');
    const retainedFocus = navigation.focusPane;
    act(() => {
      window.history.replaceState(null, '', '#/');
      navigation.openTarget({ kind: 'folder', target: '', folderPath: '' });
      retainedFocus(navigation.focusedPaneId);
    });
    expect(window.location.hash).toBe('#/');
    expect(current?.activeTarget).toEqual({ kind: 'folder', target: '', folderPath: '' });
  });

  test.each([
    ['#/foo.mdx', '#/foo.mdx'],
    ['#/foo', '#/foo'],
  ])(
    'restoring a same-stem mdx tab at the address %s leaves the address at %s',
    async (address, after) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
      seedSameStemActiveMdxSession();
      listDocuments(['foo.md', 'foo.mdx']);
      window.location.hash = address;

      render(<CloseActiveHarness />, { wrapper: ProviderHarness });

      await waitFor(() => {
        expect(screen.getByTestId('active-tab').textContent).toBe(SAME_STEM_MDX_TAB);
      });
      expect(window.location.hash).toBe(after);
    },
  );
});

describe('DocumentContext pane workspace', () => {
  afterEach(() => {
    cleanup();
    delete window.okDesktop;
    mockCollabUrl = null;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('restores pane membership and projects the focused pane through compatibility globals', async () => {
    seedPaneWorkspaceSession();
    listDocuments([OTHER_TAB_ID]);
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    expect(screen.getByTestId('pane-count').textContent).toBe('2');
    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-right');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(THIRD_TAB_ID);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Activate other in left' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-left');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    expect(window.location.hash).toBe('#/Other.md');
  });

  test('focuses the owning pane instead of duplicating an already-open target', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    await waitFor(() => {
      expect(screen.getByTestId('session-loaded').textContent).toBe('true');
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Focus left' }));
    await user.click(screen.getByRole('button', { name: 'Open existing third' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-right');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(THIRD_TAB_ID);
    expect(screen.getByTestId('pane-tabs').textContent?.match(/Third/g)).toHaveLength(1);
  });

  test('splits a tab into a focused pane without duplicating its target', async () => {
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Split other' }));

    expect(screen.getByTestId('pane-count').textContent).toBe('3');
    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-1');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    expect(screen.getByTestId('pane-tabs').textContent?.match(/Other/g)).toHaveLength(1);
  });

  test('maps a cross-pane visible drop slot around a blank tab to regular-tab order', async () => {
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Open blank in left' }));
    await user.click(screen.getByRole('button', { name: 'Interleave blank in left' }));
    await user.click(screen.getByRole('button', { name: 'Move third into visible slot' }));

    expect(screen.getByTestId('pane-tabs').textContent).toBe(
      `pane-left:${PINNED_TAB_ID},${THIRD_TAB_ID},${OTHER_TAB_ID}`,
    );
    expect(screen.getByTestId('pane-visible-tabs').textContent).toBe(
      `pane-left:${PINNED_TAB_ID},new-tab:1,${THIRD_TAB_ID},${OTHER_TAB_ID}`,
    );
  });

  test.each([
    { how: 'opened to stay', steps: [['Open fourth', 'Fourth.md']] },
    {
      how: 'previewed, and the next one previewed,',
      steps: [
        ['Preview fourth', 'Fourth.md'],
        ['Preview fifth', 'Fifth.md'],
      ],
    },
  ] as const)(
    'a page $how in a blank tab takes its place among the other tabs',
    async ({ steps }) => {
      mockCollabUrl = 'ws://localhost:1/collab';
      globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
      seedPaneWorkspaceSession();
      render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

      await waitFor(() => {
        expect(screen.getByTestId('session-loaded').textContent).toBe('true');
      });
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Open blank in left' }));
      await user.click(screen.getByRole('button', { name: 'Interleave blank in left' }));
      for (const [button, page] of steps) {
        await user.click(screen.getByRole('button', { name: button }));

        const left = `pane-left:${PINNED_TAB_ID},${docTabId(page)},${OTHER_TAB_ID}`;
        expect(screen.getByTestId('pane-visible-tabs').textContent).toContain(left);
        expect(screen.getByTestId('pane-tabs').textContent).toContain(left);
      }
    },
  );

  test('previews in one pane close each other before a background tab of the other pane', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    seedPaneWorkspaceSession();
    const { result } = renderHook(() => useDocumentContext(), { wrapper: ProviderHarness });
    await waitFor(() => expect(result.current.tabSessionLoaded).toBe(true));
    act(() => result.current.activateTabInPane('pane-left', OTHER_TAB_ID));
    act(() => result.current.activateTabInPane('pane-left', PINNED_TAB_ID));
    act(() => result.current.focusPane('pane-right'));

    const previews = Array.from({ length: MAX_POOL }, (_, index) => `Preview ${index}.md`);
    for (const documentPath of previews)
      act(() =>
        result.current.openTarget(
          { kind: 'doc', target: documentPath, documentPath },
          { disposition: 'preview' },
        ),
      );

    const loaded = result.current.poolEntries.map((entry) => entry.documentPath);
    expect(loaded).toHaveLength(MAX_POOL);
    expect(loaded).not.toContain(previews[0]);
    expect(loaded).toContain('Other.md');
  });

  test('reopens a background pane tab in its surviving owner pane', async () => {
    seedPaneWorkspaceSession();
    render(<PaneWorkspaceHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Close other in left' }));
    expect(screen.getByTestId('pane-tabs').textContent).not.toContain(OTHER_TAB_ID);

    await user.click(screen.getByRole('button', { name: 'Reopen pane tab' }));

    expect(screen.getByTestId('focused-pane').textContent).toBe('pane-left');
    expect(screen.getByTestId('active-pane-tab').textContent).toBe(OTHER_TAB_ID);
    expect(screen.getByTestId('pane-tabs').textContent).toContain(
      `pane-left:${PINNED_TAB_ID},${OTHER_TAB_ID}`,
    );
  });
});

const RENAME_FOO = docTabId('foo.md');
const RENAME_BAR = docTabId('bar.md');
const RENAME_BAZZ = docTabId('bazz.md');

function seedRenameSession() {
  window.localStorage.setItem(
    TAB_SESSION_NAME,
    JSON.stringify(
      persistedTabSession(
        [RENAME_FOO, RENAME_BAR],
        [],
        RENAME_FOO,
        new Date('2026-05-16T00:00:00.000Z').toISOString(),
      ),
    ),
  );
}

function RenameHarness({ fromPath, toPath }: RenamedDocMapping) {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="visible-tabs">{ctx.visibleTabIds.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      <button
        type="button"
        onClick={() => void ctx.reconcileLocalRename({ renamed: [{ fromPath, toPath }] })}
      >
        Rename
      </button>
    </>
  );
}

function AuthRenameHarness() {
  const ctx = useDocumentContext();
  return (
    <button
      type="button"
      onClick={() =>
        ctx.openTarget(
          { kind: 'doc', target: 'from.md', documentPath: 'from.md' },
          { disposition: 'permanent', consumeActiveNewTab: true },
        )
      }
    >
      Select source
    </button>
  );
}

describe('DocumentContext local rename reconciliation — preserves tab position', () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('renaming the open tab keeps its place and keeps it in front', async () => {
    seedRenameSession();
    render(<RenameHarness fromPath="foo.md" toPath="bazz.md" />, {
      wrapper: ProviderHarness,
    });

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${RENAME_FOO}|${RENAME_BAR}`);
    expect(screen.getByTestId('visible-tabs').textContent).toBe(`${RENAME_FOO}|${RENAME_BAR}`);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    expect(screen.getByTestId('open-tabs').textContent).toBe(`${RENAME_BAZZ}|${RENAME_BAR}`);
    expect(screen.getByTestId('visible-tabs').textContent).toBe(`${RENAME_BAZZ}|${RENAME_BAR}`);
    expect(screen.getByTestId('active-tab').textContent).toBe(RENAME_BAZZ);
  });

  test('auth rename navigates when the current target matches even if another pool doc is active', async () => {
    mockCollabUrl = 'ws://localhost:1/collab';
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    render(<AuthRenameHarness />, { wrapper: ProviderHarness });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Select source' }));

    const pool = (
      window as unknown as {
        __providerPool?: {
          open(documentPath: string): void;
          setActive(documentPath: string): void;
          onRenameRedirect?: (input: {
            fromDocumentPath: string;
            toDocumentPath: string;
            hadOpenProvider: boolean;
            hadSynced: boolean;
          }) => void;
        };
      }
    ).__providerPool;
    expect(pool).toBeDefined();
    pool?.open('other.md');
    pool?.setActive('other.md');

    act(() => {
      pool?.onRenameRedirect?.({
        fromDocumentPath: 'from.md',
        toDocumentPath: 'to.md',
        hadOpenProvider: true,
        hadSynced: true,
      });
    });
    listDocuments(['to.md', 'other.md']);

    await waitFor(() => {
      expect(window.location.hash).toBe('#/to.md');
    });
  });
});

test('Guest reconnects revalidate after disconnects and authorization changes', async () => {
  let context: ReturnType<typeof useDocumentContext> | undefined;
  function GuestHarness() {
    const value = useDocumentContext();
    useLayoutEffect(() => {
      context = value;
    }, [value]);
    return null;
  }
  const onDisconnected = vi.fn();
  const onRejected = vi.fn();
  render(
    <DocumentProvider
      readOnlyDocument={{
        documentPath: 'shared',
        docExt: '.md',
        collaborationUrl: 'ws://localhost:1/collab',
        principal: {
          id: 'guest',
          displayName: 'Guest',
          displayEmail: '',
          display_name: 'Guest',
          display_email: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          source: 'authenticated',
        },
        onDisconnected,
        onRejected,
        onRenameRedirect: vi.fn(),
      }}
    >
      <GuestHarness />
    </DocumentProvider>,
  );
  await waitFor(() => expect(context?.providerPool).toBeTruthy());
  const session = context?.collaborationSession;
  const entry = context?.providerPool?.open('shared');
  if (!session || !entry) throw new Error('Guest provider missing');
  const dispatchClose = (code: number, reason?: string) => {
    const emit: unknown = Reflect.get(session.websocket, 'emit');
    if (typeof emit !== 'function') throw new Error('The WebSocket event source is missing');
    act(() => {
      Reflect.apply(emit, session.websocket, ['close', { event: { code, reason } }]);
    });
  };
  dispatchClose(1008, 'Reconnect to refresh authentication');
  expect(onRejected).not.toHaveBeenCalled();
  expect(onDisconnected).toHaveBeenCalledOnce();
  onDisconnected.mockClear();
  dispatchClose(1000);
  expect(onDisconnected).toHaveBeenCalledOnce();
  onDisconnected.mockClear();
  dispatchClose(1008, 'Project authorization changed');
  expect(onRejected).not.toHaveBeenCalled();
  expect(onDisconnected).toHaveBeenCalledOnce();
  onDisconnected.mockClear();
  dispatchClose(1008, 'Unknown policy close');
  expect(onRejected).toHaveBeenCalledWith('policy-close');
  dispatchClose(1000);
  expect(onDisconnected).toHaveBeenCalledOnce();
});
