import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { type ComponentProps, type ReactNode, useSyncExternalStore } from 'react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { type FileAccess, FileAccessContext } from '@/cloud-web/file-access';
import { ShellFrame } from '@/cloud-web/ShellFrame';
import { installShellClients, shellNotificationsSource } from '@/cloud-web/shell-data';
import { emitOpenThread } from '@/comments/thread-bus';
import { AppHeader } from '@/components/AppHeader';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { i18n } from '@/lib/i18n';
import { __resetPaneVisibilityStoreForTests } from '@/lib/pane-visibility-store';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import {
  brainWorkspaceOptions,
  markNotificationsRead,
  NOTIFICATIONS_READ_CHANNEL,
  notificationKeys,
} from '@/notifications/notification-queries';
import {
  BRAIN_ID,
  inboxRow,
  installNotificationsApi,
  threadIdFor,
  unreadNotifications,
  WORKSPACE_ID,
} from '@/notifications/notifications-api.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';

type ControlPlane = { kind: 'none' } | { kind: 'cloud'; links: Record<string, string> };

const cloud = vi.hoisted(() => ({
  fileAccess: null as FileAccess | null,
  searchAvailable: true,
  cloudFolderMirror: false,
  controlPlane: { kind: 'none' } as ControlPlane,
  browserProjectId: null as string | null,
  principal: null as {
    id: string;
    displayName: string;
    displayEmail: string;
    display_name: string;
    display_email: string;
  } | null,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activePath: 'docs/notes',
    activeTarget: { kind: 'doc' },
    activeProvider: null,
    principal: cloud.principal,
  }),
}));

vi.mock('@/lib/brain-capabilities', async () => {
  const actual = await vi.importActual<typeof import('@/lib/brain-capabilities')>(
    '@/lib/brain-capabilities',
  );
  return {
    ...actual,
    brainCapabilities: () =>
      cloud.cloudFolderMirror
        ? { ...actual.brainCapabilities(), cloudFolderMirror: true }
        : actual.brainCapabilities(),
    subscribeBrowserBrain: () => () => {},
    getBrowserBrainId: () => cloud.browserProjectId,
    getControlPlane: () => cloud.controlPlane,
    useControlPlane: () => cloud.controlPlane,
    useServerServesSearch: () => cloud.searchAvailable,
  };
});

vi.mock('@/lib/cloud-desktop-handoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-desktop-handoff')>()),
  cloudDesktopHandoffUrl: () =>
    'openknowledge://open?brain=https%3A%2F%2Fapp.openknowledge.com%2Fbrains%2F11111111-2222-3333-4444-555555555555&path=notes.md',
}));

const syncStatus = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let current: 'connecting' | 'synced' = 'synced';
  return {
    get: () => current,
    set(next: 'connecting' | 'synced') {
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock('@/presence/use-sync-status', () => ({
  useSyncStatus: () => useSyncExternalStore(syncStatus.subscribe, syncStatus.get),
}));

vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));

vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <button type="button">Resources</button>,
}));

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'review-team',
  brainId: BRAIN_ID,
  documentId: '22222222-2222-4333-8444-555555555555',
  path: storedDocumentPath('docs/notes.md'),
  documentPath: 'docs/notes',
  docExt: '.md',
  principalId: 'principal-guest',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function HeaderProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <FileAccessContext value={cloud.fileAccess}>
          <SingleFileModeProvider>{children}</SingleFileModeProvider>
        </FileAccessContext>
      </QueryClientProvider>
    </I18nProvider>
  );
}

let runnerUrl: string;

function renderHeader() {
  return render(<AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />, {
    wrapper: HeaderProviders,
  });
}

function hostNotifications(unread: number) {
  cloud.controlPlane = {
    kind: 'cloud',
    links: {
      workspaceId: WORKSPACE_ID,
      signOutUrl: `/projects/${BRAIN_ID}/auth/sign-out`,
      loginUrl: `/projects/${BRAIN_ID}/login`,
    },
  };
  cloud.browserProjectId = BRAIN_ID;
  cloud.principal = {
    id: SETTINGS_API_ACCOUNT.id,
    displayName: 'Sam',
    displayEmail: 'sam@example.com',
    display_name: 'Sam',
    display_email: 'sam@example.com',
  };
  const api = installNotificationsApi();
  api.items = unreadNotifications(unread);
  return api;
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  serveLocalBrainBootstrap();
  runnerUrl = location.href;
});

afterEach(async () => {
  queryClient.clear();
  cleanup();
  cloud.fileAccess = null;
  cloud.searchAvailable = true;
  cloud.cloudFolderMirror = false;
  cloud.controlPlane = { kind: 'none' };
  cloud.browserProjectId = null;
  setBrowserBrainId(null);
  window.history.replaceState({}, '', runnerUrl);
  cloud.principal = null;
  syncStatus.set('synced');
  vi.useRealTimers();
  __resetPaneVisibilityStoreForTests();
  vi.unstubAllGlobals();
});

function waitForEditorWorkspace() {
  const key = brainWorkspaceOptions(SETTINGS_API_ACCOUNT.id, BRAIN_ID).queryKey;
  return waitFor(() => expect(queryClient.getQueryData(key)).toBe(WORKSPACE_ID));
}

function renderShellHeader(path: string) {
  const api = hostNotifications(1);
  const settings = installSettingsApi({
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme' }],
    brains: [{ brainId: BRAIN_ID, workspaceId: WORKSPACE_ID, name: 'Notes', alias: 'notes' }],
  });
  onTestFinished(() => {
    emitOpenThread(null);
    settings.uninstall();
    switchBrainScope({ brainPath: null });
  });
  const root = createRootRoute({ component: ShellFrame });
  const route = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/$brain',
    component: () => <AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router} />, { wrapper: HeaderProviders });
  return api;
}

describe('AppHeader in a Cloud brain', () => {
  test('reading in another tab refreshes the shell and editor counts once', async () => {
    const api = renderShellHeader('/acme/notes');
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    await waitForEditorWorkspace();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const before = api.countRequests.length;
    const listedBefore = api.listRequests.length;
    const otherTab = new BroadcastChannel(NOTIFICATIONS_READ_CHANNEL);
    onTestFinished(() => otherTab.close());
    api.items = [];
    otherTab.postMessage({ accountId: SETTINGS_API_ACCOUNT.id, tab: 'other' });
    await screen.findByRole('button', { name: 'Inbox' });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const refreshed = api.countRequests.slice(before).map((request) => request.workspaceId);
    expect(refreshed).toEqual([WORKSPACE_ID]);
    expect(api.listRequests).toHaveLength(listedBefore + 1);
  });

  test('an unlisted brain keeps inbox updates live when the shell has no bell', async () => {
    renderShellHeader('/unlisted/notes');
    await waitForEditorWorkspace();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    const key = notificationKeys(SETTINGS_API_ACCOUNT.id).unreadCounts(WORKSPACE_ID);
    queryClient.setQueryData(key, { total: 1, workspace: 1 });
    act(() => emitDocumentsChanged(['notifications']));
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  test('the shell and editor share one workspace unread count on open and live refresh', async () => {
    const api = renderShellHeader('/acme/notes');
    await screen.findByTestId('presence-bar');
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const counted = () => api.countRequests.map((request) => request.workspaceId).sort();
    expect(counted()).toEqual([null, WORKSPACE_ID]);

    const threadId = threadIdFor('new');
    api.items = inboxRow({
      subject: { kind: 'comment_thread', id: threadId },
      count: 2,
      unreadCount: 2,
    });
    api.items.push(...unreadNotifications(1, { workspaceId: 'ws_elsewhere' }));
    act(() => emitDocumentsChanged(['notifications']));
    await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(counted()).toEqual([null, WORKSPACE_ID, WORKSPACE_ID]);
    expect(api.listRequests).toHaveLength(2);

    act(() => emitOpenThread(threadId));
    await screen.findByRole('button', { name: 'Inbox' });
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    await waitFor(() => expect(api.countAnswers.length).toBeGreaterThan(3));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const key = notificationKeys(SETTINGS_API_ACCOUNT.id).unreadCounts(WORKSPACE_ID);
    expect(queryClient.getQueryData(key)).toEqual({ total: 1, workspace: 0 });
    act(() => emitOpenThread(threadIdFor('when-empty')));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]);
  });

  test('marks an opened thread read when a pending workspace mark-all fails', async () => {
    const accountId = SETTINGS_API_ACCOUNT.id;
    const key = notificationKeys(accountId).unreadCounts(WORKSPACE_ID);
    const api = renderShellHeader('/acme/notes');
    const threadId = threadIdFor('during-mark-all');
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
    await screen.findByTestId('presence-bar');
    await screen.findByRole('button', { name: 'Inbox (1 unread)' });
    await waitForEditorWorkspace();
    const pending = Promise.withResolvers<void>();
    api.holdMarkRead = () => pending.promise;
    const marking = markNotificationsRead(queryClient, shellNotificationsSource(accountId), {
      workspaceId: WORKSPACE_ID,
    });
    try {
      await waitFor(() =>
        expect(api.markReadBodies).toEqual([{ kind: 'workspace', workspaceId: WORKSPACE_ID }]),
      );
      expect(queryClient.getQueryState(key)).toMatchObject({
        status: 'success',
        fetchStatus: 'idle',
        isInvalidated: false,
        data: { workspace: 0 },
      });
      api.holdMarkRead = null;
      act(() => emitOpenThread(threadId));
      await waitFor(() => expect(api.items[0]?.readAt).toEqual(expect.any(String)));
    } finally {
      api.failMarkRead = true;
      pending.resolve();
      await marking;
    }
    await waitFor(() => expect(api.countAnswers.length).toBeGreaterThan(2));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(queryClient.getQueryData(key)).toEqual({ total: 0, workspace: 0 });
    expect(api.markReadBodies).toEqual([
      { kind: 'workspace', workspaceId: WORKSPACE_ID },
      { kind: 'thread', brainId: BRAIN_ID, threadId },
    ]);
  });

  test.each(['live update', 'background refetch'])(
    'marks a new thread read while a %s refreshes an old zero',
    async (refresh) => {
      const key = notificationKeys(SETTINGS_API_ACCOUNT.id).unreadCounts(WORKSPACE_ID);
      const api = renderShellHeader('/acme/notes');
      api.items = [];
      await screen.findByTestId('presence-bar');
      await waitFor(() =>
        expect(queryClient.getQueryData(key)).toEqual({ total: 0, workspace: 0 }),
      );
      await waitForEditorWorkspace();
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      const [counted, listed] = [api.countRequests.length, api.listRequests.length];
      const threadId = threadIdFor('new');
      api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
      const counts = Promise.withResolvers<void>();
      api.holdCount = () => counts.promise;
      api.holdList = () => counts.promise;
      try {
        act(() => {
          if (refresh === 'live update') emitDocumentsChanged(['notifications']);
          else void queryClient.refetchQueries({ queryKey: key });
        });
        await waitFor(() => expect(api.countRequests).toHaveLength(counted + 1));
        await waitFor(() => expect(api.listRequests).toHaveLength(listed + 1));
        expect(queryClient.getQueryState(key)).toMatchObject({
          data: { total: 0, workspace: 0 },
          fetchStatus: 'fetching',
          isInvalidated: refresh === 'live update',
        });
        act(() => emitOpenThread(threadId));
        await waitFor(() =>
          expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]),
        );
      } finally {
        counts.resolve();
      }
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(api.items.every((item) => item.readAt !== null)).toBe(true);
    },
  );

  test('marks a thread read when it arrived just after the same check counted the workspace as empty', async () => {
    const key = notificationKeys(SETTINGS_API_ACCOUNT.id).unreadCounts(WORKSPACE_ID);
    const api = renderShellHeader('/acme/notes');
    api.items = [];
    await screen.findByTestId('presence-bar');
    await waitForEditorWorkspace();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const threadId = threadIdFor('between-reads');
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
    const answer = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      return url.pathname === '/v1/me/notifications' && url.searchParams.has('workspaceId')
        ? Response.json({ items: [], nextCursor: null, totalCount: 0 })
        : answer(input, init);
    };
    try {
      await act(() => queryClient.refetchQueries({ queryKey: key }));
      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(queryClient.getQueryData(key)).toEqual({ total: 1, workspace: 0 });
      act(() => emitOpenThread(threadId));
      await waitFor(() =>
        expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]),
      );
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    } finally {
      globalThis.fetch = answer;
    }
  });

  test('without a shell bell an inactive cached zero does not suppress marking a thread read', async () => {
    const accountId = SETTINGS_API_ACCOUNT.id;
    queryClient.setQueryData(notificationKeys(accountId).unreadCounts(WORKSPACE_ID), {
      total: 0,
      workspace: 0,
    });
    const api = renderShellHeader('/unlisted/notes');
    const threadId = threadIdFor('new');
    api.items = inboxRow({ subject: { kind: 'comment_thread', id: threadId } });
    await screen.findByTestId('presence-bar');
    await waitForEditorWorkspace();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByTestId('notification-bell')).toBeNull();
    act(() => emitOpenThread(threadId));
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'thread', brainId: BRAIN_ID, threadId }]),
    );
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  });

  test('a Cloud brain whose server serves no search shows no search button', () => {
    cloud.searchAvailable = false;

    renderHeader();

    expect(screen.queryByRole('button', { name: /^Search/ })).toBeNull();
  });

  test('shows the inbox bell inline in a hosted brain', async () => {
    hostNotifications(3);

    renderHeader();

    expect(await screen.findByRole('button', { name: 'Inbox (3 unread)' })).toBeTruthy();
  });
});

type ShellSlots = Pick<
  ComponentProps<typeof AppHeaderHostContext>['value'] & object,
  'actions' | 'joinAction' | 'actionsUnread'
>;

function renderHeaderInShell(shell: ShellSlots, { width = 1_200 } = {}) {
  const header = document.createElement('header');
  header.style.cssText = `display:flex;width:${width}px`;
  const [leading, centre, trailing] = [0, 1, 2].map(() => document.createElement('div'));
  const [leadingSlot, centreSlot, trailingSlot, paneSlot] = [0, 1, 2, 3].map(() =>
    document.createElement('div'),
  );
  trailing.style.display = 'flex';
  trailingSlot.style.display = 'contents';
  leading.append(leadingSlot);
  centre.append(centreSlot);
  trailing.append(trailingSlot, paneSlot);
  header.append(leading, centre, trailing);
  document.body.append(header);
  onTestFinished(() => {
    cleanup();
    header.remove();
  });
  const tree = (current: ShellSlots) => (
    <AppHeaderHostContext
      value={{
        brainName: null,
        slots: {
          header,
          leading,
          leadingSlot,
          centre,
          centreSlot,
          trailing,
          trailingSlot,
          paneSlot,
        },
        onAccountSignOutChange: () => {},
        claimActions: () => () => {},
        ...current,
      }}
    >
      <AppHeader onOpenSearch={() => {}} onSearchIntent={() => {}} />
    </AppHeaderHostContext>
  );
  const view = render(tree(shell), { wrapper: HeaderProviders });
  return {
    trailing: within(trailingSlot),
    change: (next: ShellSlots) => view.rerender(tree(next)),
  };
}

describe("AppHeader in the shell's header", () => {
  test("a shared file adds presence to the shell's own list and offers no search", () => {
    cloud.fileAccess = SHARED_FILE;
    const { trailing } = renderHeaderInShell({
      actions: <button type="button">Resources</button>,
      joinAction: null,
      actionsUnread: 0,
    });

    expect(trailing.getByTestId('presence-bar')).toBeTruthy();
    expect(trailing.getByRole('button', { name: 'Resources' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Resources' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Search/ })).toBeNull();
  });

  test("the shell's Join workspace follows presence and comes before Open in Desktop and the shell's own actions", async () => {
    hostNotifications(0);
    const { trailing } = renderHeaderInShell({
      actions: <button type="button">Resources</button>,
      joinAction: <button type="button">Join workspace</button>,
      actionsUnread: 0,
    });

    const inOrder = [
      trailing.getByTestId('presence-bar'),
      trailing.getByRole('button', { name: 'Join workspace' }),
      await trailing.findByRole('link', { name: 'Open in Desktop' }),
      trailing.getByRole('button', { name: 'Resources' }),
    ];
    expect(
      inOrder.toSorted((a, b) =>
        a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
      ),
    ).toEqual(inOrder);
  });

  test("the header unfolds its actions once the shell's Join workspace goes away and the rest fits", async () => {
    hostNotifications(0);
    const shell: ShellSlots = {
      actions: <button type="button">Resources</button>,
      joinAction: (
        <button type="button" style={{ width: 1100 }}>
          Join workspace
        </button>
      ),
      actionsUnread: 0,
    };
    const { trailing, change } = renderHeaderInShell(shell);
    await screen.findByTestId('header-overflow-actions-trigger');

    change({ ...shell, joinAction: null });

    await waitFor(() => expect(screen.queryByTestId('header-overflow-actions-trigger')).toBeNull());
    expect(trailing.getByRole('button', { name: 'Resources' })).toBeTruthy();
  });

  test("when the shell's actions fold, More actions carries the shell's unread count in its badge and its name", async () => {
    const shell = (actionsUnread: number): ShellSlots => ({
      actions: <button type="button">Inbox ({actionsUnread} unread)</button>,
      joinAction: null,
      actionsUnread,
    });
    const { change } = renderHeaderInShell(shell(3), { width: 100 });
    const badge = (moreActions: HTMLElement) =>
      within(moreActions).queryByTestId('notification-count-badge')?.textContent;

    expect(
      badge(await screen.findByRole('button', { name: 'More actions (3 unread notifications)' })),
    ).toBe('3');
    change(shell(1));
    expect(
      badge(await screen.findByRole('button', { name: 'More actions (1 unread notification)' })),
    ).toBe('1');
    change(shell(0));
    expect(badge(await screen.findByRole('button', { name: 'More actions' }))).toBeUndefined();
  });
});
