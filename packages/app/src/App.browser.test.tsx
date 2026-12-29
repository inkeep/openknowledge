import { APP_HEADER_HEIGHT_PX } from '@inkeep/openknowledge-core/constants/chrome';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LocalApiOutputs } from '@inkeep/openknowledge-core/local-api';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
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
import { subscribeRoute } from '@/lib/app-route';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { brainAnswerFor, brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  clearHashWithoutNavigation,
  navigateToHash,
  pushHashWithoutNavigation,
} from '@/lib/doc-hash';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { NEW_DOC_HASH } from '@/lib/new-doc-intent';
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
  const actual = await importOriginal<object>();
  return {
    ...actual,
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
const { PropertyInlineLinks } = await import('@/components/PropertyInlineLinks');
const { isPageTakingTyping } = await import('@/editor/page-taking-typing');
const { publishListedDocuments } = await import('@/test-utils/listed-documents.test-helper');
const { openPageOnScreen } = await import('@/test-utils/page-on-screen.test-helper');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

function createBridgeConfig({ ptyAvailable = true }: { ptyAvailable?: boolean } = {}) {
  return {
    mode: 'editor' as const,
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

function createBridge({ ptyAvailable }: { ptyAvailable?: boolean } = {}) {
  return {
    terminal: {},
    editor: {
      notifyActiveTargetChanged: vi.fn(() => {}),
      notifyServerCapabilitiesChanged: vi.fn(() => {}),
    },
    cloud: createCloudNamespace(),
    config: createBridgeConfig({ ptyAvailable }),
    state: {
      query: () => Promise.resolve({}),
    },
  };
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
  | (ReturnType<typeof createBridge> & { windowKind: 'lone-file' });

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

  test('single-file windows reserve the shared header height and show no file list', () => {
    renderApp({ bridge: { ...createBridge(), windowKind: 'lone-file' } });

    expect(screen.queryByTestId('file-sidebar')).toBeNull();
    expectHeaderSpace();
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

  test('a #new-doc link from elsewhere only opens the project', async () => {
    setHash('#new-doc');
    renderApp();
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByTestId('new-item-dialog').getAttribute('data-open')).not.toBe('true');
    expect(creates).not.toHaveBeenCalled();
  });

  test('New file answers the chord a browser leaves free, whose N is a dead key on a Mac, and leaves the New folder chord alone', async () => {
    renderApp();
    const chord = { code: 'KeyN', metaKey: isMacOS(), ctrlKey: !isMacOS() };

    const newFolderLeftAlone = fireEvent.keyDown(window, { ...chord, key: 'N', shiftKey: true });
    await act(async () => {});
    expect(newFolderLeftAlone).toBe(true);
    expect(creates).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { ...chord, key: 'Dead', altKey: true });
    await waitFor(() => expect(window.location.hash).toBe('#/untitled.md'));
    expect(creates).toHaveBeenCalledOnce();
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
    setHash('#/articles/brand-new.md');
    renderApp();

    await waitFor(() => {
      expect(openTargetTransitionMock).toHaveBeenCalledWith(
        { kind: 'missing', target: 'articles/brand-new.md' },
        OPEN_FROM_ADDRESS,
      );
    });
  });

  test.each([
    { link: 'Brand New', path: 'Brand New.md', opens: true, kept: 'Flour' },
    { link: 'Brand New.mdx', path: 'Brand New.mdx', opens: false, kept: '' },
  ])(
    'a click on [[$link]] in a property opens a page that does not exist yet: $opens, and "$kept" is typed into it',
    async ({ link, path, opens, kept }) => {
      publishListedDocuments([...pages]);
      renderApp();
      renderWithI18n(<PropertyInlineLinks text={`[[${link}]]`} />);

      await page.getByRole('link', { name: link }).click();
      await userEvent.keyboard('Flour');

      expect(openTargetTransitionMock.mock.calls.map(([target]) => target)).toEqual(
        opens ? [{ kind: 'missing', target: path }] : [],
      );
      expect(isPageTakingTyping()).toBe(opens);
      expect(openPageOnScreen(path).getText()).toBe(kept);
    },
  );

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
      'an address to the stored diagram %s waits for the listing, then opens its read-only view, never a session or a file of the same name elsewhere',
      async (path) => {
        loading = true;
        pages = new Set(['notes.md']);
        assetPaths = new Set(['flows/a.mmd', 'a.mmd']);
        assetSizes = new Map([
          ['flows/a.mmd', 40],
          ['a.mmd', 40],
        ]);
        setHash(`#/${path}`);
        renderApp();
        expect(openTargetTransitionMock).not.toHaveBeenCalled();

        loading = false;
        publishWorkspace();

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

  test.each([
    [
      'a listing still loading',
      () => {
        loading = true;
      },
    ],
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

      loading = false;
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

  test('a plain click on an in-app document link asks a hidden editor to show, and no other click or link does', () => {
    renderApp();
    __resetPaneVisibilityStoreForTests();
    onTestFinished(__resetPaneVisibilityStoreForTests);
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));
    paneVisibilityStore.publish({
      editor: { open: false, onScreen: false },
      agents: null,
      terminal: null,
    });
    const requestsFromClick = (
      href: string,
      init: MouseEventInit = {},
      alreadyPrevented = false,
    ): PaneVisibilityRequest[] => {
      const link = document.createElement('a');
      link.setAttribute('href', href);
      const label = document.createElement('span');
      link.append(label);
      document.body.append(link);
      if (alreadyPrevented) link.addEventListener('click', (event) => event.preventDefault());
      window.addEventListener('click', (event) => event.preventDefault(), { once: true });
      fireEvent.click(label, init);
      link.remove();
      return requests.splice(0);
    };

    const page = '#/page-a.md';
    expect({
      'Cmd click': requestsFromClick(page, { metaKey: true }),
      'Ctrl click': requestsFromClick(page, { ctrlKey: true }),
      'Shift click': requestsFromClick(page, { shiftKey: true }),
      'Alt click': requestsFromClick(page, { altKey: true }),
      'middle-button click': requestsFromClick(page, { button: 1 }),
      'click something already handled': requestsFromClick(page, {}, true),
      'web link': requestsFromClick('https://example.com/docs'),
      'email link': requestsFromClick('mailto:someone@example.com'),
      'in-page fragment': requestsFromClick('#section'),
    }).toEqual({
      'Cmd click': [],
      'Ctrl click': [],
      'Shift click': [],
      'Alt click': [],
      'middle-button click': [],
      'click something already handled': [],
      'web link': [],
      'email link': [],
      'in-page fragment': [],
    });
    expect(requestsFromClick(page)).toEqual([{ pane: 'editor', open: true }]);
  });

  test('an address change to the document already open shows a hidden editor unless the workspace wrote it', async () => {
    activeTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
    setHash('#/page-b.md');
    renderApp();
    await Promise.resolve();
    __resetPaneVisibilityStoreForTests();
    const requests: PaneVisibilityRequest[] = [];
    paneVisibilityStore.subscribeRequests((request) => requests.push(request));

    noteWorkspaceHashWrite('#/page-a.md');
    setHash('#/page-a.md');
    await Promise.resolve();
    expect(requests).toEqual([]);

    setHash('#/page-b.md');
    await Promise.resolve();
    requests.length = 0;
    setHash('#/page-a.md');
    await Promise.resolve();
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

  test('the desktop menus are told each page and folder the window shows, once it is listed', async () => {
    const bridge = createBridge();
    const told = bridge.editor.notifyActiveTargetChanged;
    activeTarget = { kind: 'doc', target: 'docs/readme.mdx', documentPath: 'docs/readme.mdx' };
    renderApp({ bridge });
    await waitFor(() => expect(told).toHaveBeenLastCalledWith({ kind: null }));

    pages = new Set(['docs/readme.mdx']);
    pageExtensions = new Map([['docs/readme.mdx', '.mdx']]);
    publishWorkspace();
    await waitFor(() =>
      expect(told).toHaveBeenLastCalledWith({ kind: 'doc', identifier: 'docs/readme.mdx' }),
    );

    activeTarget = { kind: 'folder', target: 'docs', folderPath: 'docs' };
    publishWorkspace();
    await waitFor(() =>
      expect(told).toHaveBeenLastCalledWith({ kind: 'folder', identifier: 'docs' }),
    );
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

  test('after a dialog that took the address closes in place, the next page and the first Back are opened on purpose, and Back out of the dialog itself is not', async () => {
    renderApp();
    const opensOnPurpose = async (documentPath: string, go: () => void) => {
      openTargetTransitionMock.mockClear();
      go();
      await waitFor(() => {
        expect(window.location.hash).toBe(`#/${documentPath}`);
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: documentPath, documentPath },
          expect.objectContaining({ deliberate: true }),
        );
      });
    };
    const openDialog = async (dialogHash: string) => {
      openTargetTransitionMock.mockClear();
      clearTargetMock.mockClear();
      const entered = new Promise<void>((resolve) => {
        window.addEventListener('hashchange', () => resolve(), { once: true });
      });
      window.location.hash = dialogHash;
      await entered;
      expect(openTargetTransitionMock).not.toHaveBeenCalled();
      expect(clearTargetMock).not.toHaveBeenCalled();
    };
    const openThenCloseDialog = async (dialogHash: string) => {
      await openDialog(dialogHash);
      clearHashWithoutNavigation();
      expect(window.location.hash).toBe('');
    };

    for (const dialogHash of [
      '#upload-request=7c9e6679-7425-40de-944b-e07fc1f90ae7',
      NEW_DOC_HASH,
    ]) {
      await opensOnPurpose('page-a.md', () => {
        window.location.hash = '#/page-a.md';
      });
      await openThenCloseDialog(dialogHash);
      await opensOnPurpose('page-b.md', () => {
        window.location.hash = '#/page-b.md';
      });
      await openThenCloseDialog(dialogHash);
      await opensOnPurpose('page-b.md', () => window.history.back());

      await openDialog(dialogHash);
      window.history.back();
      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'page-b.md', documentPath: 'page-b.md' },
          expect.objectContaining({ deliberate: false }),
        ),
      );
    }
  });

  describe('the first address of a window', () => {
    let requests: PaneVisibilityRequest[] = [];

    beforeEach(() => {
      __resetPaneVisibilityStoreForTests();
      paneVisibilityStore.publish({
        editor: { open: false, onScreen: false },
        agents: null,
        terminal: null,
      });
      requests = [];
      onTestFinished(paneVisibilityStore.subscribeRequests((request) => requests.push(request)));
    });

    async function openOnPageA(): Promise<void> {
      renderApp();
      await waitFor(() =>
        expect(openTargetTransitionMock).toHaveBeenCalledWith(
          { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' },
          OPEN_FROM_ADDRESS,
        ),
      );
    }

    test('restored from its tabs does not ask a hidden editor to show', async () => {
      const navigation = performance.getEntriesByType('navigation')[0];
      expect(navigation).toMatchObject({ entryType: 'navigation', type: 'navigate' });
      expect(new URL(navigation.name).hash).toBe('');
      const announced = new Promise<void>((resolve) =>
        onTestFinished(subscribeRoute(() => resolve())),
      );
      navigateToHash('#/page-a.md');
      await announced;
      expect(window.location.hash).toBe('#/page-a.md');

      await openOnPageA();

      expect(requests).toEqual([]);
    });

    test('opened by a person asks a hidden editor to show', async () => {
      const readEntries = performance.getEntriesByType.bind(performance);
      const navigation = readEntries('navigation')[0];
      expect(navigation).toMatchObject({ entryType: 'navigation', type: 'navigate' });
      setHash('#/page-a.md');
      vi.spyOn(navigation, 'name', 'get').mockReturnValue(window.location.href);
      vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) =>
        type === 'navigation' ? [navigation] : readEntries(type),
      );

      await openOnPageA();

      expect(requests).toContainEqual({ pane: 'editor', open: true });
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

    test('a mount after a repeat app-shell crash does not reopen the page in its address, and the next address opens as usual', async () => {
      recordAppShellCrashTrip(new Error('same shell crash'));
      recordAppShellCrashTrip(new Error('same shell crash'));
      setHash('#/poison-doc.md');
      renderApp();
      await Promise.resolve();
      expect(window.location.hash).toBe('');
      expect(openTargetTransitionMock).not.toHaveBeenCalled();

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
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
