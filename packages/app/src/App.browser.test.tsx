import { APP_HEADER_HEIGHT_PX } from '@inkeep/openknowledge-core/constants/chrome';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setPresentedBrainAccess } from '@/cloud-web/file-access';
import type { ResolvedNavigationTarget as NavigationTarget } from '@/components/navigation-targets';
import type { PageMeta } from '@/components/PageListContext';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { tabIdForNavigationTarget } from '@/editor/editor-tabs';
import {
  isLinkValidationVisible,
  resetLinkValidationPolicyForTest,
} from '@/editor/link-validation-policy';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { brainAnswerFor, brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { pushHashWithoutNavigation } from '@/lib/doc-hash';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import type { ShortcutEventLike } from '@/lib/keyboard-shortcuts';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import {
  consumeHashNavigationSuppression,
  recordAppShellCrashTrip,
  resetTabSessionRestoreSuppression,
} from '@/lib/tab-session-restore-suppression';
import { noteWorkspaceHashWrite } from '@/lib/workspace-hash-writes';
import { brainApiRoute, localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

let activeTarget: NavigationTarget | null = null;
let pages = new Set<string>();
let pageMeta = new Map<string, PageMeta>();
let pageExtensions = new Map<string, string>();
let filesListedByName = new Set<string>();
let folderPaths = new Set<string>();
let assetPaths = new Set<string>();
let filePaths = new Set<string>();
let assetSizes = new Map<string, number>();
let openTabs: string[] = [];
let loading = false;
let pageListError: string | null = null;
let savedListing = false;
let tabSessionLoaded = true;
let clearTargetMock = vi.fn(() => {});
let syncOpenTabsWithKnownTargetsMock = vi.fn(() => {});

type MockOpenTargetOptions = {
  disposition: 'preview' | 'permanent';
  consumeActiveNewTab: boolean;
  deliberate?: boolean;
  preserveActiveTarget?: boolean;
};

function selectedPathForMockTarget(target: NavigationTarget): string | null {
  return 'path' in target && typeof target.path === 'string' ? target.path : null;
}

function applyOpenTargetMock(target: NavigationTarget, options: MockOpenTargetOptions) {
  const activeTabId =
    activeTarget?.kind === 'doc'
      ? activeTarget.documentPath
      : activeTarget?.kind === 'missing'
        ? activeTarget.target
        : null;
  if (
    options.preserveActiveTarget &&
    tabIdForNavigationTarget(target) === activeTabId &&
    activeTarget?.kind === target.kind &&
    activeTarget.target === target.target &&
    selectedPathForMockTarget(activeTarget) === selectedPathForMockTarget(target)
  ) {
    if (options.deliberate !== false) paneVisibilityStore.request('editor', true);
  }
}

let openTargetTransitionMock = vi.fn(applyOpenTargetMock);
function snapshot() {
  const paths = new Set([...pages, ...filesListedByName].map(storedDocumentPath));
  const tabs = openTabs;
  return {
    document: {
      activeProvider: null,
      providerPool: null,
      activePath: activeTarget?.kind === 'doc' ? activeTarget.documentPath : null,
      activeNewTabId: null,
      activeTabId:
        activeTarget?.kind === 'doc'
          ? activeTarget.documentPath
          : activeTarget?.kind === 'missing'
            ? activeTarget.target
            : null,
      activeTarget,
      clearTarget: clearTargetMock,
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: syncOpenTabsWithKnownTargetsMock,
      tabSessionLoaded,
      openTabs: tabs,
      hasCommittedTab: (tabId: string) => tabs.includes(tabId),
      closeDocument: () => {},
    },
    transition: { openTargetTransition: openTargetTransitionMock },
    listing: pageListDouble({
      assetPaths,
      assetSizes,
      error: pageListError,
      filePaths,
      folderPaths,
      loading,
      documentIndex: documentIndexOf(paths, !savedListing),
      pageExtensions,
      pageMeta,
      pages,
      savedListing,
    }),
  };
}

let workspace = snapshot();
const subscribers = new Set<() => void>();

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => subscribers.delete(notify);
}

function useWorkspace() {
  return useSyncExternalStore(subscribe, () => workspace);
}

function publishWorkspace() {
  act(() => {
    workspace = snapshot();
    for (const notify of subscribers) notify();
  });
}

vi.doMock('@/editor/DocumentContext', () => ({
  DocumentProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="document-provider">{children}</div>
  ),
  useDocumentContext: () => useWorkspace().document,
  useDocumentTransition: () => useWorkspace().transition,
}));

function useListing() {
  return useWorkspace().listing;
}

vi.doMock('@/components/PageListContext', () => ({
  PageListProvider: ({ children }: { children: ReactNode }) => children,
  usePageList: useListing,
  useOptionalPageList: useListing,
}));

vi.doMock('@/lib/api-config', () => ({
  readSharedApiConfig: async () => ({ status: 'absent' }),
}));

vi.doMock('@/lib/use-server-keepalive', () => ({
  useServerKeepalive: () => {},
}));

vi.doMock('@/components/ConnectingBanner', () => ({
  ConnectingBanner: () => <div data-testid="connecting-banner" />,
}));

vi.doMock('@/components/SystemDocSubscriber', () => ({
  SystemDocSubscriber: () => null,
}));

vi.doMock('@/components/CommandPalette', () => ({
  CommandPalette: ({ open }: { open: boolean }) => (
    <div data-testid="command-palette" data-open={String(open)} />
  ),
}));

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const { isNewItemShortcut } = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    isNewItemShortcut: (event: ShortcutEventLike) => isNewItemShortcut(event, 'mac'),
    NewItemDialog: ({ open }: { open: boolean }) => (
      <div data-testid="new-item-dialog" data-open={String(open)} />
    ),
  };
});

vi.doMock('@/components/FileSidebar', () => ({
  FileSidebar: () => <div data-testid="file-sidebar">Sidebar</div>,
}));

vi.doMock('@/components/EditorPane', async () => {
  const { useState } = await import('react');
  const { useAttachFileListHost, useFileListHost } = await import('@/components/FileListHost');
  const { useTerminalLaunch } = await import('@/components/handoff/TerminalLaunchContext');
  function EditorPane() {
    const terminal = useTerminalLaunch();
    const host = useFileListHost();
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);
    useAttachFileListHost(host, slot);
    return (
      <div data-testid="editor-pane" data-terminal-enabled={String(terminal !== null)}>
        <div data-testid="editor-file-list-slot" ref={setSlot} />
      </div>
    );
  }
  return { EditorPane };
});

const { App } = await import('./App');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

function createBridgeConfig({
  mode = 'editor',
  ptyAvailable = true,
}: {
  mode?: 'editor' | 'note';
  ptyAvailable?: boolean;
} = {}) {
  return {
    mode,
    ptyAvailable,
    projectPath: '/tmp/ok-project',
    projectKind: 'local' as const,
    capabilities: { localFs: true },
    cloudProject: null,
  };
}

function createCloudNamespace() {
  return {
    open: vi.fn(() => Promise.resolve({ ok: true, projectUrl: '' })),
    confirmIssuer: vi.fn(() => Promise.resolve()),
    cancelSignIn: vi.fn(() => Promise.resolve()),
    signOut: vi.fn(() => Promise.resolve()),
    getAuthState: vi.fn(() => Promise.resolve(null)),
    onAuthState: vi.fn(() => () => {}),
  };
}

function createBridge({
  mode,
  ptyAvailable,
}: {
  mode?: 'editor' | 'note';
  ptyAvailable?: boolean;
} = {}) {
  return {
    terminal: {},
    editor: {
      notifyActiveTargetChanged: vi.fn(() => {}),
      notifyServerCapabilitiesChanged: vi.fn(() => {}),
    },
    cloud: createCloudNamespace(),
    config: createBridgeConfig({ mode, ptyAvailable }),
    state: {
      query: () => Promise.resolve({}),
    },
  };
}

function createNoteWindowBridge() {
  return { ...createBridge({ mode: 'note' }), windowKind: 'note' as const };
}

function createLegacyBridge() {
  const { editor, ...rest } = createBridge();
  return {
    ...rest,
    editor: { notifyActiveTargetChanged: editor.notifyActiveTargetChanged },
  };
}

type TestBridge =
  | ReturnType<typeof createBridge>
  | ReturnType<typeof createLegacyBridge>
  | (ReturnType<typeof createBridge> & { windowKind: 'lone-file' | 'note' });

function appLayout() {
  const main = document.querySelector<HTMLElement>('[data-app-main]');
  const shell = main?.closest<HTMLElement>('[data-slot="sidebar-wrapper"]');
  if (!main || !shell) throw new Error('the app content or sidebar wrapper is missing');
  return { main, shell };
}

function expectHeaderSpace() {
  const { main, shell } = appLayout();
  const header = screen.getByRole('banner').getBoundingClientRect();
  expect(header.height).toBe(APP_HEADER_HEIGHT_PX);
  for (const el of [main, shell]) {
    const bounds = el.getBoundingClientRect();
    expect(bounds.top).toBe(header.bottom);
    expect(bounds.bottom).toBe(window.innerHeight);
  }
  expect(main.getAttribute('role')).toBeNull();
  expect(within(shell).queryByRole('main')).toBeNull();
}

function renderApp({ bridge = null }: { bridge?: TestBridge | null } = {}) {
  if (bridge) {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: bridge,
    });
  }
  workspace = snapshot();
  renderWithI18n(<App />);
}

const OPEN_FROM_ADDRESS = {
  deliberate: false,
  disposition: 'permanent',
  consumeActiveNewTab: true,
  preserveActiveTarget: true,
} as const;

function setHash(hash: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
}

describe('App runtime wiring', () => {
  const creates = vi.fn<() => void>();
  beforeEach(({ onTestFinished }) => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    __resetFileOpsCapabilityStoreForTests();
    Reflect.deleteProperty(window, 'okDesktop');
    window.history.replaceState(null, '', '/');
    activeTarget = null;
    pages = new Set([
      'reports/index.md',
      'page-a.md',
      'page-b.md',
      'page-c.md',
      'poison-doc.md',
      'other-doc.md',
      'kept-doc.md',
    ]);
    pageMeta = new Map();
    pageExtensions = new Map();
    filesListedByName = new Set();
    folderPaths = new Set(['reports']);
    assetPaths = new Set();
    filePaths = new Set();
    assetSizes = new Map();
    openTabs = [];
    loading = false;
    pageListError = null;
    savedListing = false;
    tabSessionLoaded = true;
    creates.mockClear();
    const settings = installSettingsApi({ brainSettings: { local: {} } });
    onTestFinished(() => settings.uninstall());
    const beneath = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'GET' && localApiRoute(input) === 'doc-notices') {
        return Response.json({
          items: [],
          nextCursor: null,
        } satisfies LocalApiOutputs['docNotices']['list']);
      }
      if (method === 'POST' && brainApiRoute(input) === 'documents') {
        creates();
        return Response.json(
          {
            document: documentItem('untitled.md'),
            etag: '"r1"',
            summary: null,
            brokenLinks: [],
            brokenLinkSuppression: null,
            hints: [],
          } satisfies PublicApiOutputs['brains']['documents']['create'],
          { status: 201 },
        );
      }
      return beneath(input, init);
    });
    clearTargetMock = vi.fn(() => {});
    syncOpenTabsWithKnownTargetsMock = vi.fn(() => {});
    openTargetTransitionMock = vi.fn(applyOpenTargetMock);
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'okDesktop');
    __resetPaneVisibilityStoreForTests();
    __resetLocalMenuActionBusForTests();
    vi.restoreAllMocks();
  });

  describe('direct Cloud links while the file list loads', () => {
    const brainPath = '/workspace/brain';
    const path = storedDocumentPath('page-a.md');

    function openLink() {
      const lookup = Promise.withResolvers<{ path: typeof path; size: number }>();
      const principal = brainPrincipalFor('editor');
      window.history.replaceState(null, '', `${brainPath}/~/${path}`);
      switchBrainScope({ brainPath });
      onTestFinished(() => switchBrainScope({ brainPath: null }));
      setPresentedBrainAccess(brainPath, {
        kind: 'member',
        brain: brainAnswerFor('12345678-1234-4234-8234-123456789012', principal),
        principalId: principal.id,
        linkedPage: lookup.promise,
      });
      pages.clear();
      loading = true;
      renderApp();
      return lookup;
    }

    test('a late lookup leaves a newer page address alone', async () => {
      const lookup = openLink();
      window.history.pushState(null, '', `${brainPath}/~/page-b.md`);
      lookup.resolve({ path, size: 12 });
      await lookup.promise;
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
    });

    test.each(['fresh', 'restored'])('a %s tab respects the page size limit', async (tab) => {
      if (tab === 'restored') {
        activeTarget = { kind: 'doc', target: path, documentPath: path };
        openTabs = [path];
      }
      const lookup = openLink();
      const size = DOCUMENT_OPEN_BYTE_LIMIT + 1;
      lookup.resolve({ path, size });
      await lookup.promise;
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'large-file',
          target: path,
          documentPath: path,
          size,
          limit: DOCUMENT_OPEN_BYTE_LIMIT,
        },
        OPEN_FROM_ADDRESS,
      );
    });
  });

  describe('cloud project landing document', () => {
    beforeEach(() => {
      window.history.replaceState(null, '', '/projects/12345678-1234-4234-8234-123456789012');
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    });

    afterEach(() => {
      setBrowserBrainEntryAccess(null);
      window.history.replaceState(null, '', '/');
    });

    test('opens the root README ahead of a root index and nested READMEs', async () => {
      pages = new Set(['docs/README.md', 'index.md', 'README.md']);
      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
          { disposition: 'permanent', consumeActiveNewTab: true, sidebarActivation: 'automatic' },
        ),
      );
      expect(window.location.hash).toBe('#/README.md');
    });

    test('opens a root index when there is no root README', async () => {
      pages = new Set(['docs/README.md', 'index.md']);
      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'index.md', documentPath: 'index.md' },
          { disposition: 'permanent', consumeActiveNewTab: true, sidebarActivation: 'automatic' },
        ),
      );
    });

    test('accepts a case-insensitive README.md entry and lands only once', async () => {
      pages = new Set(['readme.md']);
      pageExtensions = new Map([['readme.md', '']]);
      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/readme.md'));
      expect(openTargetTransitionMock).toHaveBeenCalledOnce();
      setHash('');
      publishWorkspace();
      expect(openTargetTransitionMock).toHaveBeenCalledOnce();
    });

    test('does not replace an explicit link or restored tab', async () => {
      pages = new Set(['README.md', 'docs/guide.md']);
      setHash('#/docs/guide.md');
      renderApp();
      await waitFor(() => expect(openTargetTransitionMock).toHaveBeenCalled());
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
        expect.anything(),
      );
      cleanup();

      setHash('');
      activeTarget = { kind: 'doc', target: 'docs/guide.md', documentPath: 'docs/guide.md' };
      renderApp();
      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
        expect.anything(),
      );
    });

    test('does not open a nested README or an MDX-only root README', async () => {
      pages = new Set(['docs/README.md', 'README.mdx']);
      pageMeta = new Map([
        ['README.mdx', { size: 0, modified: '2026-01-01T00:00:00.000Z', docExt: '.mdx' }],
      ]);
      renderApp();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('');
    });

    test('leaves the explicit root folder route alone', async () => {
      pages = new Set(['README.md']);
      setHash('#/');
      renderApp();

      await waitFor(() => expect(openTargetTransitionMock).toHaveBeenCalled());
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        { kind: 'doc', target: 'README.md', documentPath: 'README.md' },
        expect.anything(),
      );
      expect(window.location.hash).toBe('#/');
    });

    test('leaves the local project startup unchanged', async () => {
      window.history.replaceState(null, '', '/');
      pages = new Set(['README.md']);
      renderApp();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('');
    });

    test('waits for the page list and restored tab session', async () => {
      pages = new Set(['README.md']);
      loading = true;
      tabSessionLoaded = false;
      renderApp();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      loading = false;
      pageListError = 'Pages unavailable';
      publishWorkspace();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      tabSessionLoaded = true;
      publishWorkspace();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      pageListError = null;
      publishWorkspace();
      await waitFor(() => expect(window.location.hash).toBe('#/README.md'));
    });
  });

  describe('note window chrome reduction', () => {
    test('single-file windows reserve the shared header height like ordinary windows', () => {
      renderApp({ bridge: { ...createBridge(), windowKind: 'lone-file' } });

      expect(screen.queryByTestId('file-sidebar')).toBeNull();
      expectHeaderSpace();
    });

    test('keeps the editor and the connecting banner', () => {
      renderApp({ bridge: createNoteWindowBridge() });

      expect(screen.getByTestId('editor-pane')).not.toBeNull();
      expect(screen.getByTestId('connecting-banner')).not.toBeNull();
      expect(screen.getByTestId('editor-window-chrome-drag-strip')).toBeInTheDocument();
    });

    test('the global command-palette shortcut opens search in a web project', async () => {
      renderApp({ bridge: null });

      expect(screen.queryByTestId('command-palette')).toBeNull();
      fireEvent.keyDown(window, { key: 'p', code: 'KeyP', metaKey: true });
      fireEvent.keyDown(window, { key: 'p', code: 'KeyP', ctrlKey: true });

      expect((await screen.findByTestId('command-palette')).getAttribute('data-open')).toBe('true');
    });
  });

  test("the project's own choice to hide broken links reaches its editors", async () => {
    const settings = installSettingsApi({
      brainSettings: { local: { stored: { 'validation.links': 'off' } } },
    });
    onTestFinished(() => settings.uninstall());
    resetLinkValidationPolicyForTest();
    onTestFinished(resetLinkValidationPolicyForTest);
    expect(isLinkValidationVisible()).toBe(true);

    renderApp();

    await expect.poll(isLinkValidationVisible).toBe(false);
  });

  test('a desktop host without PTY capability keeps terminal launching disabled', () => {
    renderApp({ bridge: createBridge() });
    expect(screen.getByTestId('editor-pane').getAttribute('data-terminal-enabled')).toBe('true');
    cleanup();
    renderApp({ bridge: createBridge({ ptyAvailable: false }) });

    expect(screen.getByTestId('editor-pane').getAttribute('data-terminal-enabled')).toBe('false');
  });

  test('passes tracked non-markdown files to tab reconciliation', async () => {
    filePaths = new Set(['LICENSE', 'pnpm-workspace.yaml']);
    pageMeta = new Map([
      ['reports/index.md', { size: 0, modified: '2026-01-01T00:00:00.000Z', docExt: '' }],
    ]);

    renderApp();

    await waitFor(() => {
      expect(syncOpenTabsWithKnownTargetsMock).toHaveBeenCalledWith({
        index: workspace.listing.documentIndex,
        pages,
        folderPaths,
        assetPaths,
        filePaths,
        pageExtensions: new Map([['reports/index.md', '']]),
      });
    });

    pageMeta = new Map([
      ['reports/index.md', { size: 0, modified: '2026-01-01T00:00:00.000Z', docExt: '.md' }],
    ]);
    publishWorkspace();

    await waitFor(() => {
      expect(syncOpenTabsWithKnownTargetsMock).toHaveBeenLastCalledWith({
        index: workspace.listing.documentIndex,
        pages,
        folderPaths,
        assetPaths,
        filePaths,
        pageExtensions: new Map([['reports/index.md', '.md']]),
      });
    });
  });

  test('a #new-doc link from elsewhere only opens the project', async () => {
    setHash('#new-doc');
    renderApp();
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByTestId('new-item-dialog').getAttribute('data-open')).not.toBe('true');
    expect(creates).not.toHaveBeenCalled();
  });

  test('opens New file from the macOS Option+Cmd+N fallback, which reports a dead key', async () => {
    renderApp();
    expect(creates).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Dead', code: 'KeyN', metaKey: true, altKey: true });
    await waitFor(() => expect(window.location.hash).toBe('#/untitled.md'));
    expect(creates).toHaveBeenCalledOnce();
  });

  test('does not claim Cmd+Shift+N from the desktop new-folder accelerator', () => {
    renderApp({ bridge: createBridge() });

    const event = new KeyboardEvent('keydown', {
      key: 'N',
      metaKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.getByTestId('new-item-dialog').getAttribute('data-open')).toBe('false');
  });

  test('hash navigation opens the downgraded folder-index target, not the pre-downgrade result', async () => {
    setHash('#/reports/');

    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'folder', target: 'reports', folderPath: 'reports' },
        OPEN_FROM_ADDRESS,
      );
    });
  });

  test('hash navigation defers an unresolvable folder hash instead of opening a tab', async () => {
    setHash('#/articles/.openknowledge/');

    renderApp();
    await act(async () => {});

    expect(openTargetTransitionMock).not.toHaveBeenCalled();
    expect(clearTargetMock).not.toHaveBeenCalled();

    await act(async () => {
      window.history.pushState(null, '', `${window.location.pathname}#/reports/`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'folder', target: 'reports', folderPath: 'reports' },
        expect.objectContaining({ preserveActiveTarget: true }),
      );
    });
  });

  test('hash navigation still opens an unresolvable document hash in create mode', async () => {
    for (const hash of ['#/articles/brand-new', '#/articles/brand-new.mdx', '#/page-a.mdx']) {
      setHash(hash);
      renderApp();
      await act(async () => {});
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(clearTargetMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe(hash);
      cleanup();
    }

    setHash('#/articles/brand-new.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'missing', target: 'articles/brand-new.md' },
        OPEN_FROM_ADDRESS,
      );
    });
  });

  test('a document whose name contains a "#" opens instead of clearing the target', async () => {
    pages = new Set(['# 2 - Tokens.md']);
    setHash('#/%23%202%20-%20Tokens.md');

    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: '# 2 - Tokens.md', documentPath: '# 2 - Tokens.md' },
        OPEN_FROM_ADDRESS,
      );
    });
    expect(clearTargetMock).not.toHaveBeenCalled();
  });

  test('delegates an already-active hash target to the provider without reopening it', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    setHash('#/page-a.md');

    renderApp();

    await Promise.resolve();
    expect(openTargetTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
      {
        deliberate: false,
        disposition: 'permanent',
        consumeActiveNewTab: true,
        preserveActiveTarget: true,
      },
    );
  });

  test('refreshes an active missing target after the page list resolves it', async () => {
    activeTarget = { kind: 'missing', target: 'page-a.md' };
    setHash('#/page-a.md');

    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
        {
          deliberate: false,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });
  });

  describe('an address to a stored file on a cloud project', () => {
    beforeEach(() => {
      window.history.replaceState(null, '', '/projects/12345678-1234-4234-8234-123456789012');
      setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    });

    afterEach(() => {
      setBrowserBrainEntryAccess(null);
      window.history.replaceState(null, '', '/');
    });

    test.each(['flows/a.mmd', 'a.mmd'])(
      'a typed address to the stored diagram %s opens its read-only view, never a session or a file of the same name elsewhere',
      async (path) => {
        pages = new Set(['notes.md']);
        assetPaths = new Set(['flows/a.mmd', 'a.mmd']);
        assetSizes = new Map([
          ['flows/a.mmd', 40],
          ['a.mmd', 40],
        ]);
        setHash(`#/${path}`);

        renderApp();

        await waitFor(() => expect(window.location.hash).toBe(`#/__asset__/${path}`));
        await waitFor(() =>
          expect(openTargetTransitionMock).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'asset', assetPath: path }),
            expect.objectContaining({ consumeActiveNewTab: true, preserveActiveTarget: true }),
          ),
        );
        expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'doc' }),
          expect.anything(),
        );
      },
    );

    test('a session address to a file that is now a text document opens the document', async () => {
      pages = new Set(['config.json']);
      pageExtensions = new Map([['config.json', '']]);
      setHash('#/__file__/config.json');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/config.json'));
      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'doc', documentPath: 'config.json' }),
          expect.anything(),
        ),
      );
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ documentPath: '__file__/config.json' }),
        expect.anything(),
      );
    });

    test('a typed address to a stored code file opens its read-only view, never a session or a page', async () => {
      pages = new Set(['notes.md']);
      assetPaths = new Set(['src/a.ts']);
      assetSizes = new Map([['src/a.ts', 40]]);
      setHash('#/src/a.ts');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/src/a.ts'));
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc' }),
        expect.anything(),
      );
    });

    test('a session address to a stored code file opens its read-only view', async () => {
      assetPaths = new Set(['src/a.ts']);
      setHash('#/__file__/src/a.ts');

      renderApp();

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/src/a.ts'));
      expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc' }),
        expect.anything(),
      );
    });

    test('a shared address opened before the listing loads opens the file once it loads', async () => {
      loading = true;
      assetPaths = new Set(['flows/a.mmd', 'src/a.py']);
      setHash('#/flows/a.mmd');
      renderApp();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

      loading = false;
      publishWorkspace();

      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/flows/a.mmd'));
      cleanup();

      loading = true;
      setHash('#/src/a.py');
      renderApp();
      loading = false;
      publishWorkspace();
      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/src/a.py'));
      cleanup();
    });

    test('an address to a stored file the editor cannot keep opens the file view', async () => {
      assetPaths = new Set(['big.ts', 'photo.png']);
      assetSizes = new Map([['big.ts', 900 * 1024]]);
      setHash('#/big.ts');
      renderApp();
      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/big.ts'));
      cleanup();

      setHash('#/photo.png');
      renderApp();
      await waitFor(() => expect(window.location.hash).toBe('#/__asset__/photo.png'));
      cleanup();
    });

    test('a page of the same name keeps priority over the stored file', async () => {
      pages = new Set(['src/a.ts']);
      pageExtensions = new Map([['src/a.ts', '']]);
      assetPaths = new Set(['src/a.ts']);
      setHash('#/src/a.ts');

      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'doc', documentPath: 'src/a.ts' }),
          expect.objectContaining({ preserveActiveTarget: true }),
        ),
      );
      expect(window.location.hash).toBe('#/src/a.ts');
    });

    test('an address that names no page and no stored file is left to the page route', async () => {
      assetPaths = new Set(['src/a.ts']);
      setHash('#/src/b.ts');

      renderApp();
      await act(async () => {});

      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('#/src/b.ts');
    });
  });

  test('a local project keeps opening a typed text-file address as a document', async () => {
    assetPaths = new Set(['src/a.ts']);
    filesListedByName = new Set(['src/a.ts']);
    setHash('#/src/a.ts');

    renderApp();

    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'doc', documentPath: 'src/a.ts' }),
        expect.anything(),
      ),
    );
    expect(window.location.hash).toBe('#/src/a.ts');
  });

  test('a local project opens the preview of an image named by its page address, on load and on a later address change', async () => {
    assetPaths = new Set(['photo.png', 'art/flow.svg']);
    setHash('#/photo.png');
    renderApp();
    await waitFor(() => expect(window.location.hash).toBe('#/__asset__/photo.png'));

    window.location.hash = '#/art/flow.svg';
    await waitFor(() => expect(window.location.hash).toBe('#/__asset__/art/flow.svg'));
    expect(openTargetTransitionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'asset', assetPath: 'art/flow.svg' }),
      expect.anything(),
    );

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/__asset__/photo.png'));
  });

  test('an asset link to a path the listing knows only as a document opens that document', async () => {
    pages = new Set(['settings.json']);
    pageExtensions = new Map([['settings.json', '']]);
    pageMeta = new Map([
      ['settings.json', { size: 0, modified: '2026-01-01T00:00:00.000Z', docExt: '.json' }],
    ]);
    setHash('#/__asset__/settings.json');

    renderApp();

    await waitFor(() => expect(window.location.hash).toBe('#/settings.json'));
    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'settings.json', documentPath: 'settings.json' },
        expect.objectContaining({ consumeActiveNewTab: true, preserveActiveTarget: true }),
      ),
    );
    expect(openTargetTransitionMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'asset' }),
      expect.anything(),
    );
  });

  test('an asset link to a path the listing knows as a file keeps opening the file', async () => {
    pages = new Set(['settings.json']);
    filePaths = new Set(['settings.json']);
    setHash('#/__asset__/settings.json');

    renderApp();

    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'asset', assetPath: 'settings.json' }),
        expect.objectContaining({ consumeActiveNewTab: true, preserveActiveTarget: true }),
      ),
    );
    expect(window.location.hash).toBe('#/__asset__/settings.json');
  });

  test('an asset link opened before the listing loads moves to the document once the listing knows it', async () => {
    loading = true;
    pages = new Set(['config.json']);
    pageExtensions = new Map([['config.json', '']]);
    setHash('#/__asset__/config.json');
    renderApp();

    await waitFor(() =>
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'asset', assetPath: 'config.json' }),
        expect.anything(),
      ),
    );
    expect(window.location.hash).toBe('#/__asset__/config.json');

    loading = false;
    publishWorkspace();

    await waitFor(() => expect(window.location.hash).toBe('#/config.json'));
  });

  test.each([
    [
      'a saved offline listing',
      () => {
        savedListing = true;
      },
    ],
    [
      'a failed listing',
      () => {
        pageListError = 'listing failed';
      },
    ],
  ])(
    'an asset link waits for the live listing over %s before it moves to the document',
    async (_label, arrange) => {
      pages = new Set(['config.json']);
      pageExtensions = new Map([['config.json', '']]);
      arrange();
      setHash('#/__asset__/config.json');
      renderApp();

      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'asset', assetPath: 'config.json' }),
          expect.objectContaining({ preserveActiveTarget: true }),
        ),
      );
      expect(window.location.hash).toBe('#/__asset__/config.json');

      savedListing = false;
      pageListError = null;
      publishWorkspace();

      await waitFor(() => expect(window.location.hash).toBe('#/config.json'));
    },
  );

  test('navigation-history subscription cleans up before remount and invokes each action once', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const forward = vi.spyOn(window.history, 'forward').mockImplementation(() => {});
    renderApp();
    cleanup();
    renderApp();

    emitLocalMenuAction('navigate-back');
    expect(back).toHaveBeenCalledOnce();
    expect(forward).not.toHaveBeenCalled();

    emitLocalMenuAction('navigate-forward');
    expect(back).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
  });

  test('history traversal reuses the preview slot instead of opening a permanent tab', async () => {
    setHash('#/page-a.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-a.md',
          documentPath: 'page-a.md',
        },
        {
          deliberate: false,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });

    pushHashWithoutNavigation('#/page-b.md', 'permanent');
    pushHashWithoutNavigation('#/page-c.md', 'permanent');
    openTargetTransitionMock.mockClear();

    window.history.back();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-b.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-b.md',
          documentPath: 'page-b.md',
        },
        expect.objectContaining({
          deliberate: true,
          disposition: 'preview',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        }),
      );
    });

    openTargetTransitionMock.mockClear();
    window.history.back();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-a.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-a.md',
          documentPath: 'page-a.md',
        },
        expect.objectContaining({
          deliberate: true,
          disposition: 'preview',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        }),
      );
    });

    openTargetTransitionMock.mockClear();
    window.history.forward();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-b.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-b.md',
          documentPath: 'page-b.md',
        },
        expect.objectContaining({
          deliberate: true,
          disposition: 'preview',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        }),
      );
    });
  });

  test('a traversal whose open changed nothing opens as a preview again on the next render', async () => {
    setHash('#/page-a.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
        expect.objectContaining({ disposition: 'permanent' }),
      );
    });

    pushHashWithoutNavigation('#/page-b.md', 'permanent');
    pushHashWithoutNavigation('#/page-c.md', 'permanent');
    openTargetTransitionMock.mockClear();

    window.history.back();

    await waitFor(() => {
      expect(window.location.hash).toBe('#/page-b.md');
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
        expect.objectContaining({ disposition: 'preview' }),
      );
    });
    expect(openTargetTransitionMock).toHaveBeenCalledTimes(1);

    const retryTransitionMock = vi.fn(
      (
        _: NavigationTarget,
        _options: { disposition: 'preview' | 'permanent'; consumeActiveNewTab: boolean },
      ) => {},
    );
    openTargetTransitionMock = retryTransitionMock;
    publishWorkspace();

    await waitFor(() => expect(retryTransitionMock).toHaveBeenCalledTimes(1));
    expect(retryTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
      expect.objectContaining({ disposition: 'preview' }),
    );

    activeTarget = { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' };
    publishWorkspace();
    retryTransitionMock.mockClear();

    window.location.hash = '#/page-c.md';
    await waitFor(() => {
      expect(retryTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-c.md', documentPath: 'page-c.md' },
        expect.objectContaining({ disposition: 'permanent' }),
      );
    });
  });

  test('a traversal deferred while the page list loads opens as a preview once it loads', async () => {
    setHash('#/page-a.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
        expect.objectContaining({ disposition: 'permanent' }),
      );
    });

    pushHashWithoutNavigation('#/page-b.md', 'permanent');
    pushHashWithoutNavigation('#/page-c.md', 'permanent');
    loading = true;
    publishWorkspace();
    openTargetTransitionMock.mockClear();

    const traversalHandled = new Promise<void>((resolve) => {
      window.addEventListener('hashchange', () => resolve(), { once: true });
    });
    window.history.back();
    await traversalHandled;

    expect(window.location.hash).toBe('#/page-b.md');
    expect(openTargetTransitionMock).not.toHaveBeenCalled();

    loading = false;
    publishWorkspace();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
        expect.objectContaining({ disposition: 'preview' }),
      );
    });
  });

  test('direct hash navigation preserves the active tab', async () => {
    setHash('#/page-a.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-a.md',
          documentPath: 'page-a.md',
        },
        {
          deliberate: false,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });

    openTargetTransitionMock.mockClear();
    window.history.pushState(null, '', `${window.location.pathname}#/page-b.md`);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    window.dispatchEvent(new HashChangeEvent('hashchange'));

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        {
          kind: 'doc',
          target: 'page-b.md',
          documentPath: 'page-b.md',
        },
        {
          deliberate: true,
          disposition: 'permanent',
          consumeActiveNewTab: true,
          preserveActiveTarget: true,
        },
      );
    });
  });

  test('keeps a sidebar preview disposition while the active workspace publication lags', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    openTabs = ['page-a.md'];
    setHash('#/page-a.md');
    renderApp();

    await Promise.resolve();
    openTargetTransitionMock.mockClear();

    pushHashWithoutNavigation('#/page-b.md', 'preview');
    openTabs = ['page-a.md', 'page-b.md'];
    publishWorkspace();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
        expect.objectContaining({ disposition: 'preview' }),
      );
    });
  });

  function editorRequestsFromClick(
    href: string,
    init: MouseEventInit = {},
    options: { readonly alreadyPrevented?: boolean } = {},
  ): PaneVisibilityRequest[] {
    renderApp();
    __resetPaneVisibilityStoreForTests();
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    const link = document.createElement('a');
    link.setAttribute('href', href);
    const label = document.createElement('span');
    link.append(label);
    document.body.append(link);
    if (options.alreadyPrevented) link.addEventListener('click', (event) => event.preventDefault());

    window.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(label, init);

    link.remove();
    __resetPaneVisibilityStoreForTests();
    return requests;
  }

  test('a plain click on an in-app document link asks a hidden editor to show', () => {
    expect(editorRequestsFromClick('#/page-a.md')).toEqual([{ pane: 'editor', open: true }]);
  });

  test.each<[string, string, MouseEventInit, boolean]>([
    ['a Cmd click', '#/page-a.md', { metaKey: true }, false],
    ['a Ctrl click', '#/page-a.md', { ctrlKey: true }, false],
    ['a Shift click', '#/page-a.md', { shiftKey: true }, false],
    ['an Alt click', '#/page-a.md', { altKey: true }, false],
    ['a middle-button click', '#/page-a.md', { button: 1 }, false],
    ['a click something already handled', '#/page-a.md', {}, true],
    ['a click on a web link', 'https://example.com/docs', {}, false],
    ['a click on an email link', 'mailto:someone@example.com', {}, false],
    ['a click on an in-page fragment', '#section', {}, false],
  ])('%s leaves a hidden editor hidden', (_label, href, init, alreadyPrevented) => {
    expect(editorRequestsFromClick(href, init, { alreadyPrevented })).toEqual([]);
  });

  test('an address change to the document already open shows a hidden editor unless the workspace wrote it', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    setHash('#/page-a.md');
    renderApp();
    await Promise.resolve();
    __resetPaneVisibilityStoreForTests();
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));

    noteWorkspaceHashWrite('#/page-a.md');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(requests).toEqual([]);

    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(requests).toEqual([{ pane: 'editor', open: true }]);
    expect(openTargetTransitionMock).toHaveBeenCalledWith(
      { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
      {
        deliberate: true,
        disposition: 'permanent',
        consumeActiveNewTab: true,
        preserveActiveTarget: true,
      },
    );
    __resetPaneVisibilityStoreForTests();
  });

  test('active doc and folder targets are pushed to the desktop bridge', async () => {
    const bridge = createBridge();
    activeTarget = { kind: 'doc', target: 'docs/readme.mdx', documentPath: 'docs/readme.mdx' };

    renderApp({ bridge });
    await act(async () => {});
    expect(bridge.editor.notifyActiveTargetChanged).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'doc' }),
    );

    cleanup();
    pages = new Set(['docs/readme.mdx']);
    pageExtensions = new Map([['docs/readme.mdx', '.mdx']]);
    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({
        kind: 'doc',
        identifier: 'docs/readme.mdx',
      });
    });

    cleanup();
    activeTarget = { kind: 'folder', target: 'docs', folderPath: 'docs' };

    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({
        kind: 'folder',
        identifier: 'docs',
      });
    });
  });

  test('server capability flags are pushed to the desktop bridge as they arrive', async () => {
    const bridge = createBridge();
    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyServerCapabilitiesChanged).toHaveBeenCalledWith({
        fileOps: DISK_FILE_OPS_CAPABILITIES,
        canEdit: true,
      });
    });

    act(() => {
      setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false });
    });

    await waitFor(() => {
      expect(bridge.editor.notifyServerCapabilitiesChanged).toHaveBeenCalledWith({
        fileOps: { ...DISK_FILE_OPS_CAPABILITIES, duplicate: false },
        canEdit: true,
      });
    });
  });

  test('the capability push is inert on a shell whose bridge lacks the channel', async () => {
    const bridge = createLegacyBridge();

    expect(() => renderApp({ bridge })).not.toThrow();

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalled();
    });
    act(() => setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, duplicate: false }));

    expect(screen.getByTestId('document-provider')).not.toBeNull();
    expect(screen.getByTestId('file-sidebar')).not.toBeNull();
    expect(screen.getByTestId('editor-pane')).not.toBeNull();
  });

  test('active asset targets are pushed to the desktop bridge', async () => {
    const bridge = createBridge();
    activeTarget = {
      kind: 'asset',
      target: 'images/logo.png',
      assetPath: 'images/logo.png',
      mediaKind: 'image',
    };

    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({
        kind: 'asset',
        identifier: 'images/logo.png',
      });
    });
  });

  test('missing and folder-index targets collapse to the project-scope desktop snapshot', async () => {
    const bridge = createBridge();
    activeTarget = { kind: 'missing', target: 'missing/path' };

    renderApp({ bridge });

    await waitFor(() => {
      expect(bridge.editor.notifyActiveTargetChanged).toHaveBeenCalledWith({ kind: null });
    });
  });

  test('active-target push is a web-mode no-op without the desktop bridge', () => {
    activeTarget = { kind: 'doc', target: 'docs/readme.mdx', documentPath: 'docs/readme.mdx' };

    renderApp();

    expect(screen.getByTestId('file-sidebar')).not.toBeNull();
  });

  test('the app header supersedes the drag strip in an ordinary editor window', () => {
    renderApp({ bridge: createBridge() });

    expect(screen.getByRole('banner')).not.toBeNull();
    expect(screen.queryByTestId('editor-window-chrome-drag-strip')).toBeNull();
  });

  test('web host does not render the Electron-only drag strip', () => {
    renderApp();

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByTestId('editor-window-chrome-drag-strip')).toBeNull();
  });

  describe('application header placement', () => {
    test('paints above both the file list and the editor, in document order', () => {
      renderApp();

      const header = screen.getByRole('banner');
      const { shell } = appLayout();
      expect(header.compareDocumentPosition(shell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        header.compareDocumentPosition(screen.getByTestId('file-sidebar')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        header.compareDocumentPosition(screen.getByTestId('editor-pane')) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    test('takes its height out of the shell below it so nothing overflows the viewport', () => {
      renderApp();

      expectHeaderSpace();
      const { main } = appLayout();
      const style = getComputedStyle(main);
      expect(style.paddingInlineStart).toBe('8px');
      expect(style.paddingInlineEnd).toBe('8px');
      expect(style.paddingBottom).toBe('8px');
      expect(style.overflow).toBe('visible');
      expect(style.borderStartEndRadius).toBe('0px');
      expect(style.borderEndEndRadius).toBe('0px');
    });

    test('its search button opens the command palette', async () => {
      renderApp();

      expect(screen.queryByTestId('command-palette')).toBeNull();
      fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: 'Search' }));
      expect((await screen.findByTestId('command-palette')).getAttribute('data-open')).toBe('true');
    });
  });

  describe('repeat-crash recovery hash suppression', () => {
    afterEach(() => {
      resetTabSessionRestoreSuppression();
      consumeHashNavigationSuppression();
      window.history.replaceState(null, '', '/');
    });

    test('a suppressed cloud mount does not reopen the root README', async () => {
      pages = new Set(['README.md']);
      window.history.replaceState(null, '', '/projects/12345678-1234-4234-8234-123456789012');
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/README.md');

      renderApp();

      await Promise.resolve();
      expect(window.location.hash).toBe('');
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
    });

    test('a mount after a repeat app-shell crash does not reopen the document named in the hash', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');

      renderApp();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(window.location.hash).toBe('');
    });

    test('desktop mode: the suppressed mount drops the hash before the session gate lifts', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      tabSessionLoaded = false;
      setHash('#/poison-doc.md');

      renderApp({ bridge: createBridge() });

      await Promise.resolve();
      expect(window.location.hash).toBe('');

      tabSessionLoaded = true;
      publishWorkspace();

      await Promise.resolve();
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
    });

    test('hash navigation resumes immediately after the suppressed mount', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');
      renderApp();
      await Promise.resolve();
      openTargetTransitionMock.mockClear();

      window.history.pushState(null, '', `${window.location.pathname}#/other-doc.md`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'other-doc.md', documentPath: 'other-doc.md' },
          {
            deliberate: true,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
    });

    test('a single crash trip leaves mount-time hash navigation intact', async () => {
      recordAppShellCrashTrip(new Error('one-off crash'));
      setHash('#/kept-doc.md');

      renderApp();

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'kept-doc.md', documentPath: 'kept-doc.md' },
          {
            deliberate: false,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
      expect(window.location.hash).toBe('#/kept-doc.md');
    });

    test('an overlay-dialog hash survives the suppressed mount and still consumes the latch', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7');

      renderApp();

      await Promise.resolve();
      expect(window.location.hash).toBe('#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7');

      cleanup();
      setHash('#/kept-doc.md');
      renderApp();

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'kept-doc.md', documentPath: 'kept-doc.md' },
          {
            deliberate: false,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
      expect(window.location.hash).toBe('#/kept-doc.md');
    });

    test('suppression is one-mount-scoped: a fresh mount navigates the hash normally', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');
      renderApp();
      await Promise.resolve();
      cleanup();

      setHash('#/poison-doc.md');
      renderApp();

      await waitFor(() => {
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'poison-doc.md', documentPath: 'poison-doc.md' },
          {
            deliberate: false,
            disposition: 'permanent',
            consumeActiveNewTab: true,
            preserveActiveTarget: true,
          },
        );
      });
    });
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
