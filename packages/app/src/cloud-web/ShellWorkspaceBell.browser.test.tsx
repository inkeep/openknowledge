import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { use, useLayoutEffect, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { BannerToaster, closeBannerToasts } from '@/components/header-banner-toast.test-helper';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFailure,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { setInboxUnreadOnly } from '@/notifications/inbox-unread-preference';
import {
  inboxRow,
  installNotificationsApi,
  type NotificationsApiFake,
  threadIdFor,
} from '@/notifications/notifications-api.test-helper';
import type { NotificationItem } from '@/notifications/notifications-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { FileAccess } from './file-access';
import { ShellFrame } from './ShellFrame';
import { ShellTopBar, type ShellTopBarSlotSetters } from './ShellTopBar';
import { ShellWorkspaceBell } from './ShellWorkspaceBell';
import { shellQueries } from './shell-data';
import { NORTHWIND_SHARED_FILE } from './workspace-join.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const ACME_THREADS = 55;
const ROADMAP = {
  brainId: '7b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const HANDBOOK = {
  brainId: '8c2f3d45-6e7a-4b9c-8d1e-2f3a4b5c6d7e',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};

let installed: SettingsApiFake | undefined;
let api: NotificationsApiFake;

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function renderBellAt(path: string, items: NotificationItem[], options: SettingsApiOptions = {}) {
  api = installNotificationsApi();
  api.items = items;
  installed = installSettingsApi({
    workspaces: [ACME, DOCS],
    brains: [ROADMAP, HANDBOOK],
    ...options,
  });
  const root = createRootRoute({ component: Outlet });
  const bell = () => <ShellWorkspaceBell />;
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/$workspace', component: bell }),
      createRoute({ getParentRoute: () => root, path: '/$workspace/$brain', component: bell }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: 'ws_acme',
  brainId: '9d3a4e56-7f8b-4c0d-9e2f-3a4b5c6d7e8f',
  documentId: '00000000-0000-4000-8000-0000000000f1',
  path: storedDocumentPath('launch-plan.md'),
  documentPath: 'launch-plan',
  docExt: '.md',
  principalId: 'usr_bell',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

const NO_SLOTS: ShellTopBarSlotSetters = {
  header: () => undefined,
  leading: () => undefined,
  leadingSlot: () => undefined,
  centre: () => undefined,
  centreSlot: () => undefined,
  trailing: () => undefined,
  trailingSlot: () => undefined,
  paneSlot: () => undefined,
};

function renderTopBarWithSharedFileAt(path: string, options: SettingsApiOptions = {}) {
  api = installNotificationsApi();
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP], ...options });
  const root = createRootRoute({ component: Outlet });
  const topBar = () => (
    <ShellSidebarProvider>
      <ShellTopBar slotSetters={NO_SLOTS} brainInert={false} actionsClaimed={false} />
    </ShellSidebarProvider>
  );
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: '/$workspace', component: topBar }),
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        beforeLoad: () => ({ access: SHARED_FILE }),
        component: topBar,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function brainEntries(): NotificationItem[] {
  return [
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('t-roadmap') },
      workspaceId: ACME.workspaceId,
      brainId: ROADMAP.brainId,
      title: 'Q3 plan',
      latestAt: Date.now() - 60_000,
    }),
    ...inboxRow({
      subject: { kind: 'comment_thread', id: threadIdFor('t-handbook') },
      workspaceId: ACME.workspaceId,
      brainId: HANDBOOK.brainId,
      title: 'Onboarding',
    }),
  ];
}

function bellLabel(): string | null {
  return screen.queryByTestId('notification-bell')?.getAttribute('aria-label') ?? null;
}

async function entryLabels(): Promise<string[]> {
  const popover = await screen.findByTestId('inbox-popover');
  const links = await within(popover).findAllByRole('link');
  return links.map((link) => {
    const label = link.getAttribute('aria-label') ?? '';
    return label.slice(0, label.lastIndexOf(','));
  });
}

describe('the web shell bell', () => {
  test('keyboard focus reads its workspace once without marking anything read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderBellAt('/acme', brainEntries());
    const bell = await screen.findByRole('button', { name: 'Inbox (2 unread)' });
    await userEvent.tab();
    expect(document.activeElement).toBe(bell);
    await waitFor(() => expect(api.listRequests).toHaveLength(1));
    expect(api.listRequests[0]?.workspaceId).toBe(ACME.workspaceId);
    expect(screen.queryByTestId('inbox-popover')).toBeNull();
    await userEvent.keyboard('{Enter}');
    expect(await entryLabels()).toHaveLength(2);
    expect(api.listRequests).toHaveLength(1);
    expect(api.markReadBodies).toEqual([]);
  });

  test("lists only its own workspace's notifications, paging to older ones with Load more", async () => {
    renderBellAt('/acme', [
      ...Array.from({ length: ACME_THREADS }, (_, index) =>
        inboxRow({
          subject: { kind: 'comment_thread', id: threadIdFor(`acme-thread-${index}`) },
          workspaceId: ACME.workspaceId,
          brainId: ROADMAP.brainId,
          title: `Acme plan ${index}`,
          latestAt: Date.now() - (index + 1) * 60_000,
        }),
      ).flat(),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('docs-thread') },
        workspaceId: DOCS.workspaceId,
        title: 'Docs secret',
      }),
    ]);
    await waitFor(() => expect(bellLabel()).toBe(`Inbox (${ACME_THREADS} unread)`));
    await userEvent.click(screen.getByTestId('notification-bell'));
    const firstPage = await entryLabels();
    expect(firstPage.length).toBeGreaterThan(0);
    expect(firstPage.length).toBeLessThan(ACME_THREADS);
    await userEvent.click(
      within(screen.getByTestId('inbox-popover')).getByRole('button', { name: 'Load more' }),
    );
    await waitFor(async () => expect(await entryLabels()).toHaveLength(ACME_THREADS));
    const labels = await entryLabels();
    expect(labels.every((label) => label.includes('Acme plan'))).toBe(true);
    expect(api.listRequests.every((request) => request.workspaceId === ACME.workspaceId)).toBe(
      true,
    );
    expect(
      within(screen.getByTestId('inbox-popover')).queryByRole('button', { name: 'Load more' }),
    ).toBeNull();
  });

  test('in a brain, still counts and lists the whole workspace, with no brain filter', async () => {
    renderBellAt('/acme/roadmap', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () =>
      expect((await entryLabels()).toSorted()).toEqual([
        'Unread: Alex replied in Onboarding, Handbook',
        'Unread: Alex replied in Q3 plan, Roadmap',
      ]),
    );
    expect(screen.queryByRole('combobox', { name: 'Filter by brain' })).toBeNull();
  });

  test('lowers its badge after a read in the inbox', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    const [firstRow] = within(screen.getByTestId('inbox-popover')).getAllByRole('link');
    if (firstRow === undefined) throw new Error('the inbox lists no entries');
    await userEvent.hover(firstRow);
    await userEvent.click(
      within(firstRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
  });

  test('Mark all as read clears the bell before the server answers', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const { promise: markReadHeld, resolve: releaseMarkRead } = Promise.withResolvers<void>();
    onTestFinished(() => releaseMarkRead());
    api.holdMarkRead = () => markReadHeld;
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));

    await userEvent.click(
      within(screen.getByTestId('inbox-popover')).getByRole('button', {
        name: 'Mark all as read',
      }),
    );

    await waitFor(() => expect(bellLabel()).toBe('Inbox'));
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'workspace', workspaceId: ACME.workspaceId }]),
    );
    expect(bellLabel()).toBe('Inbox');
  });

  test('opening the inbox reads the count the bell already holds, asking the server for no count of its own', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const countsBefore = api.countRequests.length;

    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    await within(screen.getByTestId('inbox-popover')).findByRole('button', {
      name: 'Mark all as read',
    });

    expect(api.countRequests.length).toBe(countsBefore);
  });

  test("marking a row read lowers the bell and the all-workspace count by that row's unread notifications before the server answers", async () => {
    renderBellAt('/acme', [
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-roadmap') },
        workspaceId: ACME.workspaceId,
        brainId: ROADMAP.brainId,
        title: 'Q3 plan',
        count: 4,
        unreadCount: 3,
        latestAt: Date.now() - 60_000,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-handbook') },
        workspaceId: ACME.workspaceId,
        brainId: HANDBOOK.brainId,
        title: 'Onboarding',
        count: 2,
        unreadCount: 2,
        latestAt: Date.now() - 120_000,
      }),
      ...inboxRow({
        subject: { kind: 'comment_thread', id: threadIdFor('t-docs') },
        workspaceId: DOCS.workspaceId,
        brainId: null,
      }),
    ]);
    const total = shellQueries(SETTINGS_API_ACCOUNT.id).unreadCount(null);
    void queryClient.fetchQuery(total);
    await waitFor(() => expect(bellLabel()).toBe('Inbox (5 unread)'));
    await waitFor(() => expect(queryClient.getQueryData(total.queryKey)).toBe(6));
    const notificationIds = api.items
      .filter((item) => item.brainId === ROADMAP.brainId && item.readAt === null)
      .map(({ id }) => id);
    const { promise: markReadHeld, resolve: releaseMarkRead } = Promise.withResolvers<void>();
    onTestFinished(() => releaseMarkRead());
    api.holdMarkRead = () => markReadHeld;
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    const [roadmapRow] = within(screen.getByTestId('inbox-popover')).getAllByRole('link');
    if (roadmapRow === undefined) throw new Error('the inbox lists no entries');

    await userEvent.hover(roadmapRow);
    await userEvent.click(
      within(roadmapRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );

    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    expect(queryClient.getQueryData(total.queryKey)).toBe(3);
    await waitFor(() =>
      expect(api.markReadBodies).toEqual([{ kind: 'notifications', notificationIds }]),
    );
    releaseMarkRead();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(bellLabel()).toBe('Inbox (2 unread)');
  });

  test('on the workspace home, counts and lists the whole workspace', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
  });
});

const PRIVATE_PLANS_ID = '9d3a4e56-7f8b-4c0d-9e2f-3a4b5c6d7e8f';
const PRIVATE_PLANS = {
  brainId: PRIVATE_PLANS_ID,
  workspaceId: ACME.workspaceId,
  name: 'Private plans',
  alias: 'private-plans',
};
const SHARED_DOCUMENT_ID = '00000000-0000-4000-8000-0000000000f1';

function fileShared(): NotificationItem[] {
  return inboxRow({
    subject: { kind: 'document', id: SHARED_DOCUMENT_ID },
    eventName: 'document_shared',
    workspaceId: ACME.workspaceId,
    brainId: PRIVATE_PLANS_ID,
    title: 'launch-plan',
  });
}

const LAUNCH_PLAN_SHARED = {
  id: SHARED_DOCUMENT_ID,
  brainId: PRIVATE_PLANS_ID,
  title: 'launch-plan',
  sharedBy: { id: 'user-sharer', name: 'Alex', image: null, email: 'sharer@example.test' },
  etag: '"grant_1"',
  sharedAt: '2026-11-03T14:29:52.642Z',
  createdAt: '2026-11-03T14:29:52.642Z',
  workspaceId: ACME.workspaceId,
  workspaceAlias: ACME.alias,
  workspaceName: ACME.name,
  workspaceStanding: 'member' as const,
  url: 'https://example.com/acme/private-plans/~/launch-plan',
};

test('a guest opens the named brain from a role change without workspace details', async () => {
  const guest = { ...ROADMAP, guestWorkspace: ACME };
  const router = renderBellAt(
    '/acme',
    inboxRow({
      subject: { kind: 'brain', id: ROADMAP.brainId },
      workspaceId: ACME.workspaceId,
      eventName: 'brain_role_changed',
      title: 'Roadmap',
      actors: [
        {
          createdBy: {
            id: 'user_alex_000000000000000000000',
            name: 'Alex',
            email: null,
            image: null,
          },
          actor: null,
        },
      ],
    }),
    { workspaces: [DOCS], brains: [guest] },
  );
  await userEvent.click(await screen.findByTestId('notification-bell'));
  const link = await within(await screen.findByTestId('inbox-popover')).findByRole('link', {
    name: /Alex changed your role in Roadmap/,
  });
  expect(link.textContent?.match(/Roadmap/g)).toHaveLength(1);
  expect(link.getAttribute('href')).toMatch(/^\/acme\/roadmap/);
  await userEvent.click(link);
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/acme\/roadmap/));
  expect(installed?.requests.map((request) => request.operation)).not.toContain('workspaces.get');
});

describe('a file shared with you in the bell', () => {
  test('opens the file at its address, naming the file and who shared it but no brain', async () => {
    const router = renderBellAt('/acme', fileShared(), {
      brains: [ROADMAP, PRIVATE_PLANS],
      sharedFilePages: [[LAUNCH_PLAN_SHARED]],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = await screen.findByTestId('inbox-popover');
    const row = await within(popover).findByRole('link', {
      name: /Alex shared launch-plan with you/,
    });
    expect(row.getAttribute('href')).toBe('/acme/private-plans/~/launch-plan');
    expect(row.getAttribute('aria-label')).not.toMatch(/Private plans/);

    await userEvent.click(row);

    await waitFor(() =>
      expect({
        pathname: router.state.location.pathname,
        hash: router.state.location.hash,
      }).toEqual({ pathname: '/acme/private-plans/~/launch-plan', hash: '' }),
    );
  });

  test('opens nothing for a file that is no longer shared with you', async () => {
    renderBellAt('/acme', fileShared(), { sharedFilePages: [[]] });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = await screen.findByTestId('inbox-popover');
    await within(popover).findByText(/Alex shared launch-plan with you/);
    expect(within(popover).queryByRole('link', { name: /launch-plan/ })).toBeNull();
  });
});

describe('the top bar while only a shared file is open', () => {
  test("a workspace member keeps the workspace's bell, counting the whole workspace", async () => {
    renderTopBarWithSharedFileAt('/acme/private#/launch-plan');
    api.items = brainEntries();
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
  });

  test('a page-only Guest can answer a pending brain invitation from the bell', async () => {
    renderTopBarWithSharedFileAt('/northwind/private#/launch-plan', {
      workspaces: [],
      brains: [],
      sharedFilePages: [[NORTHWIND_SHARED_FILE]],
      brainInvitationsForYou: [brainInvitationForYou()],
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Inbox (1 unread)' }));
    const panel = within(screen.getByTestId('inbox-popover'));
    expect(await panel.findByRole('button', { name: 'Accept' })).toHaveAccessibleDescription(
      /invited you to Design/,
    );
  });
});

function invitationForYou(workspaceId: string, workspaceName: string, fields = {}) {
  return {
    kind: 'workspace' as const,
    id: `inv-${workspaceId}`,
    workspaceId,
    workspaceAlias: workspaceId,
    workspaceName,
    invitedBy: {
      id: 'user-inviter',
      name: 'Ada Park',
      image: null,
      email: 'inviter@example.test',
    },
    email: 'sam@example.com',
    role: 'member' as const,
    status: 'pending',
    acceptedByYou: false,
    brains: [],
    member: false,
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2027-01-01T12:00:00.000Z',
    ...fields,
  };
}

function brainInvitationForYou(): NonNullable<
  SettingsApiOptions['brainInvitationsForYou']
>[number] {
  const { id, workspaceId, workspaceAlias, workspaceName, invitedBy, createdAt, expiresAt, email } =
    invitationForYou('ws_studio', 'Studio');
  return {
    kind: 'brain',
    id,
    workspaceId,
    workspaceAlias,
    workspaceName,
    invitedBy,
    createdAt,
    expiresAt,
    email,
    role: 'viewer',
    status: 'pending',
    acceptedByYou: false,
    brainAlias: 'design',
    brainName: 'Design',
    brainId: '11111111-2222-4333-8444-555555555555',
    etag: '"invitation-1"',
  };
}

function invitationRows(): string[] {
  return within(screen.getByTestId('inbox-popover'))
    .queryAllByTestId('inbox-invitation-sentence')
    .map((sentence) => sentence.textContent ?? '');
}

describe('invitations for you in the web shell inbox', () => {
  test('a pending brain invitation names the brain and the role separately from joining the workspace', async () => {
    renderBellAt('/acme', [], { brainInvitationsForYou: [brainInvitationForYou()] });
    await userEvent.click(await screen.findByRole('button', { name: 'Inbox (1 unread)' }));
    const panel = screen.getByTestId('inbox-popover');
    await within(panel).findByRole('button', { name: 'Accept' });
    expect(panel.textContent).toContain(
      'Ada Park (inviter@example.test) invited you to Design as a viewer.',
    );
    expect(within(panel).queryByRole('button', { name: 'Join Studio' })).toBeNull();
    expect(within(panel).getByRole('button', { name: 'Accept' })).toHaveAccessibleDescription(
      'Ada Park (inviter@example.test) invited you to Design as a viewer.',
    );
    await userEvent.click(within(panel).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(panel.textContent).not.toContain('Design'));
    expect(
      installed?.requests.some((request) => request.operation === 'me.invitations.decline'),
    ).toBe(true);
  });

  test.each([
    ['opens the brain', true, '/studio/design'],
    ['stays here while the brain is not ready', false, '/acme'],
  ] as const)(
    'accepting a brain invitation confirms it and %s',
    async (_outcome, ready, destination) => {
      onTestFinished(closeBannerToasts);
      const offer = brainInvitationForYou();
      renderWithI18n(<BannerToaster />);
      const router = renderBellAt('/acme', [], {
        brainInvitationsForYou: [offer],
        brains: ready
          ? [
              {
                brainId: offer.brainId,
                workspaceId: offer.workspaceId,
                guestWorkspace: {
                  alias: 'studio',
                  name: 'Studio',
                },
                alias: 'design',
                name: 'Design',
              },
            ]
          : [],
      });
      await userEvent.click(await screen.findByRole('button', { name: 'Inbox (1 unread)' }));
      const panel = within(screen.getByTestId('inbox-popover'));
      await userEvent.click(await panel.findByRole('button', { name: 'Accept' }));
      await screen.findByRole('dialog', { name: 'You accepted the invitation to Design.' });
      await waitFor(() => expect(router.state.location.pathname).toBe(destination));
      expect(installed?.requests.map((request) => request.operation)).toContain('brains.get');
    },
  );

  const CANCELED_INVITATION =
    'This invitation to Design can no longer be used. Ask Ada Park to send you a new one.';

  async function openCanceledBrainInvitation(
    refusal: SettingsApiFailure = { status: 409, code: 'INVITATION_UNUSABLE' },
  ) {
    onTestFinished(closeBannerToasts);
    renderWithI18n(<BannerToaster />);
    renderBellAt('/acme', [], { brainInvitationsForYou: [brainInvitationForYou()] });
    await userEvent.click(await screen.findByRole('button', { name: 'Inbox (1 unread)' }));
    const popover = screen.getByTestId('inbox-popover');
    await within(popover).findByText('Design');
    if (!installed) throw new Error('Missing settings API');
    installed.replaceEveryAnswer('me.invitations.list', { items: [], nextCursor: null });
    installed.failNext('me.invitations.accept', refusal);
    installed.failNext('me.invitations.decline', refusal);
    return { api: installed, popover };
  }

  test.each([
    ['was canceled', { status: 409, code: 'INVITATION_UNUSABLE' }],
    ['is gone with its brain', { status: 404 }],
  ] as const)(
    'accepting a brain invitation that %s says so and takes its row away',
    async (_reason, refusal) => {
      const { popover } = await openCanceledBrainInvitation(refusal);
      await userEvent.click(within(popover).getByRole('button', { name: 'Accept' }));
      await screen.findByRole('dialog', { name: CANCELED_INVITATION });
      await waitFor(() => expect(within(popover).queryByText('Design')).toBeNull());
    },
  );

  test('a refused brain invitation that is still pending keeps its row and explains itself there', async () => {
    onTestFinished(closeBannerToasts);
    renderWithI18n(<BannerToaster />);
    renderBellAt('/acme', [], { brainInvitationsForYou: [brainInvitationForYou()] });
    await userEvent.click(await screen.findByRole('button', { name: 'Inbox (1 unread)' }));
    const panel = within(screen.getByTestId('inbox-popover'));
    const accept = await panel.findByRole('button', { name: 'Accept' });
    installed?.failNext('me.invitations.accept', { status: 409, code: 'INVITATION_UNUSABLE' });
    await userEvent.click(accept);
    expect((await panel.findByTestId('brain-invitation-refused')).textContent).toBe(
      'This invitation cannot be accepted right now. Ask Ada Park (inviter@example.test) for a new invitation.',
    );
    await waitFor(() => expect(panel.getByRole('button', { name: 'Decline' })).toBeEnabled());
    expect(panel.getByText('Design')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: CANCELED_INVITATION })).toBeNull();
  });

  test('accepting a canceled brain invitation still says so when the inbox closes first', async () => {
    const { api, popover } = await openCanceledBrainInvitation();
    const held = api.hold('me.invitations.accept');
    try {
      const accept = within(popover).getByRole('button', { name: 'Accept' });
      accept.focus();
      await userEvent.keyboard('{Enter}');
      await held.reached;
      await waitFor(() => expect(accept).toHaveAttribute('aria-disabled', 'true'));
      expect(accept).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(popover.isConnected).toBe(false));
    } finally {
      held.release();
    }
    await screen.findByRole('dialog', { name: CANCELED_INVITATION });
    await waitFor(() => expect(bellLabel()).toBe('Inbox'));
  });

  test('declining a brain invitation that was canceled takes its row away without asking for a new one', async () => {
    const { popover } = await openCanceledBrainInvitation();
    await userEvent.click(within(popover).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(within(popover).queryByText('Design')).toBeNull());
    expect(screen.queryByRole('dialog', { name: CANCELED_INVITATION })).toBeNull();
  });

  test('a decline confirmed after the inbox closes removes only that brain invitation', async () => {
    const design = brainInvitationForYou();
    renderBellAt('/acme', [], {
      brainInvitationsForYou: [
        design,
        {
          ...design,
          id: 'inv-research',
          brainName: 'Research',
          brainAlias: 'research',
          brainId: HANDBOOK.brainId,
        },
      ],
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Inbox (3 unread)' }));
    const panel = await screen.findByTestId('inbox-popover');
    const row = (await within(panel).findByText('Design')).closest('li');
    if (!row || !installed) throw new Error('Missing Design invitation');
    const held = installed.hold('me.invitations.decline');
    try {
      const decline = within(row).getByRole('button', { name: 'Decline' });
      decline.focus();
      await userEvent.keyboard('{Enter}');
      await held.reached;
      await waitFor(() => expect(decline).toHaveAttribute('aria-disabled', 'true'));
      expect(decline).toHaveFocus();
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(panel.isConnected).toBe(false));
    } finally {
      held.release();
    }
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    await userEvent.click(screen.getByTestId('notification-bell'));
    const reopened = within(await screen.findByTestId('inbox-popover'));
    await reopened.findByText('Research');
    expect(reopened.queryByText('Design')).toBeNull();
    expect(reopened.getByRole('button', { name: 'Join Northwind' })).toBeTruthy();
  });

  test('lists your pending invitations at the top; Decline takes its invitation away and Join opens the joined workspace', async () => {
    const router = renderBellAt('/acme', [], {
      invitationsForYou: [
        invitationForYou('ws_northwind', 'Northwind', { role: 'admin' }),
        invitationForYou(ACME.workspaceId, ACME.name, {
          member: true,
          invitedBy: { id: 'user-unnamed', name: '', image: null, email: null },
        }),
      ],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    await waitFor(() =>
      expect(invitationRows()).toEqual([
        'Ada Park (inviter@example.test) invited you to the Northwind workspace as an admin',
        'Someone invited you to the Acme workspace',
      ]),
    );
    const popover = screen.getByTestId('inbox-popover');

    await userEvent.click(
      within(popover).getByRole('button', { name: 'Decline the invitation to Acme' }),
    );
    await waitFor(() =>
      expect(invitationRows()).toEqual([
        'Ada Park (inviter@example.test) invited you to the Northwind workspace as an admin',
      ]),
    );
    expect(within(popover).getByRole('heading', { name: 'Invitations' })).toHaveFocus();

    await userEvent.click(within(popover).getByRole('button', { name: 'Join Northwind' }));
    await waitFor(() =>
      expect(router.state.location.href).toBe('/~/workspaces/ws_northwind?arrival=invited'),
    );
    expect(installed?.workspaces.map((workspace) => workspace.id)).toContain('ws_northwind');
  });

  test('Join on an invitation to the workspace you are in keeps you there and takes the invitation away', async () => {
    const router = renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou(ACME.workspaceId, ACME.name, { member: true })],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    await userEvent.click(await within(popover).findByRole('button', { name: 'Join Acme' }));
    await waitFor(() => expect(within(popover).queryByTestId('inbox-invitations')).toBeNull());
    expect(within(popover).getByRole('heading', { name: 'Inbox' })).toHaveFocus();
    expect(router.state.location.href).toBe('/acme');
  });

  test('inside a brain, the bell counts pending invitations with the workspace and the inbox lists them', async () => {
    renderBellAt('/acme/roadmap', brainEntries(), {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (3 unread)'));
    await userEvent.click(await screen.findByTestId('notification-bell'));
    await waitFor(() =>
      expect(invitationRows()).toEqual([
        'Ada Park (inviter@example.test) invited you to the Northwind workspace',
      ]),
    );
  });

  test('the bell counts each pending invitation until it is answered, and Mark all as read stays hidden with only invitations pending', async () => {
    renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByTestId('notification-bell'));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(api.listRequests).toEqual([]);
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    await within(popover).findByRole('button', { name: 'Decline the invitation to Northwind' });
    expect(within(popover).queryByRole('button', { name: 'Mark all as read' })).toBeNull();
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Decline the invitation to Northwind' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox'));
    expect(within(popover).getByRole('heading', { name: 'Inbox' })).toHaveFocus();
  });

  test('Join says and announces that it is joining while the accept is in flight', async () => {
    const router = renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    const join = await within(popover).findByRole('button', { name: 'Join Northwind' });
    const status = within(popover).getByTestId('inbox-answer-status');
    expect(status.textContent).toBe('');
    const held = installed?.hold('me.invitations.accept');
    if (held === undefined) throw new Error('the settings API fake is not installed');
    try {
      await userEvent.click(join);
      await held.reached;
      const joining = await within(popover).findByRole('button', { name: 'Joining Northwind' });
      expect(joining.textContent).toBe('Joining');
      expect(status.textContent).toBe('Joining Northwind…');
    } finally {
      held.release();
    }
    await waitFor(() =>
      expect(router.state.location.href).toBe('/~/workspaces/ws_northwind?arrival=invited'),
    );
  });

  test('Join stays idle while the inbox announces Decline', async () => {
    renderBellAt('/acme', [], {
      invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
    });
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');
    const decline = await within(popover).findByRole('button', {
      name: 'Decline the invitation to Northwind',
    });
    const status = within(popover).getByTestId('inbox-answer-status');
    const held = installed?.hold('me.invitations.decline');
    if (held === undefined) throw new Error('the settings API fake is not installed');
    try {
      await userEvent.click(decline);
      await held.reached;
      const join = within(popover).getByRole('button', { name: 'Join Northwind' });
      expect(join.textContent).toBe('Join');
      expect(join).not.toHaveAttribute('aria-busy');
      expect(status.textContent).toBe('Declining the invitation to Northwind…');
    } finally {
      held.release();
    }
    await waitFor(() => expect(within(popover).queryByTestId('inbox-invitations')).toBeNull());
  });

  test('the bell counts every pending invitation past the first 100, and Join and Decline each take one away', async () => {
    renderBellAt('/acme', [], {
      invitationsForYou: [
        invitationForYou(ACME.workspaceId, ACME.name, { member: true }),
        ...Array.from({ length: 100 }, (_, index) =>
          invitationForYou(`ws_crowd_${index}`, `Crowd ${index}`),
        ),
      ],
    });
    await waitFor(() => expect(bellLabel()).toBe('Inbox (101 unread)'));
    await userEvent.click(await screen.findByTestId('notification-bell'));
    const popover = screen.getByTestId('inbox-popover');

    await userEvent.click(await within(popover).findByRole('button', { name: 'Join Acme' }));
    await waitFor(() => expect(bellLabel()).toBe('Inbox (100 unread)'));
    await userEvent.click(
      within(popover).getByRole('button', { name: 'Decline the invitation to Crowd 0' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (99 unread)'));
  });

  test.each([
    ['brain', 'Accept', 'Join Northwind'],
    ['workspace', 'Join Northwind', 'Accept'],
  ] as const)(
    'the inbox keeps everything else when %s invitations fail to load, and Try again brings them back',
    async (failing, missing, kept) => {
      renderBellAt('/acme', brainEntries(), {
        invitationsForYou: [invitationForYou('ws_northwind', 'Northwind')],
        brainInvitationsForYou: [brainInvitationForYou()],
      });
      const recover = installed?.failEvery(
        'me.invitations.list',
        { status: 400 },
        (request) => request.params.kind === failing,
      );
      await waitFor(() => expect(bellLabel()).toBe('Inbox (3 unread)'));
      await userEvent.click(await screen.findByTestId('notification-bell'));
      expect((await entryLabels()).length).toBeGreaterThan(0);
      const inbox = within(screen.getByTestId('inbox-popover'));
      await inbox.findByText("Couldn't load invitations.");
      await inbox.findByRole('button', { name: kept });
      expect(inbox.queryByRole('button', { name: missing })).toBeNull();
      recover?.();
      await userEvent.click(inbox.getByRole('button', { name: 'Try again' }));
      await inbox.findByRole('button', { name: missing });
      expect(inbox.queryByText("Couldn't load invitations.")).toBeNull();
    },
  );

  test('the inbox says when invitations fail to refresh after it already loaded none', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const keys = settingsKeys(SETTINGS_API_ACCOUNT.id);
    await waitFor(() => {
      expect(queryClient.getQueryState(keys.brainOffers())?.status).toBe('success');
      expect(queryClient.getQueryState(keys.invitationsForYou())?.status).toBe('success');
    });
    installed?.failEvery('me.invitations.list', { status: 400 });
    await queryClient.invalidateQueries({ queryKey: keys.brainOffers() });
    await userEvent.click(screen.getByTestId('notification-bell'));
    await within(screen.getByTestId('inbox-popover')).findByText("Couldn't load invitations.");
  });
});

function AcmeUnreadCount() {
  const host = use(AppHeaderHostContext);
  const claimActions = host?.claimActions;
  useLayoutEffect(() => claimActions?.(), [claimActions]);
  const unread = useQuery(shellQueries(SETTINGS_API_ACCOUNT.id).unreadCount(ACME.workspaceId)).data;
  return host?.actions ? <output aria-label="Unread in Acme">{unread ?? ''}</output> : null;
}

test('the shell keeps its notifications live while the page header holds its bell folded away', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  api = installNotificationsApi();
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP, HANDBOOK] });
  const root = createRootRoute({ component: ShellFrame });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        component: AcmeUnreadCount,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme/roadmap'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const count = await screen.findByLabelText('Unread in Acme');
  await waitFor(() => expect(count.textContent).toBe('0'));
  expect(screen.queryByTestId('notification-bell')).toBeNull();

  const { queryKey } = shellQueries(SETTINGS_API_ACCOUNT.id).unreadCount(ACME.workspaceId);
  api.items = brainEntries();
  await expect
    .poll(() => {
      const unread = count.textContent;
      if (unread === '0' && queryClient.isFetching({ queryKey, exact: true }) === 0) {
        emitDocumentsChanged(['notifications']);
      }
      return unread;
    })
    .toBe('2');
});

test('the inbox stays open and in place while the page takes over the top bar actions', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  api = installNotificationsApi();
  api.items = brainEntries();
  installed = installSettingsApi({ workspaces: [ACME], brains: [ROADMAP, HANDBOOK] });
  let claimTopBarActions = (): void => {
    throw new Error('the page has not mounted');
  };
  function ClaimingPage() {
    const host = use(AppHeaderHostContext);
    const [claimed, setClaimed] = useState(false);
    claimTopBarActions = () => setClaimed(true);
    useLayoutEffect(() => (claimed ? host?.claimActions() : undefined), [claimed, host]);
    return <div data-testid="page-actions">{host?.actions}</div>;
  }
  const root = createRootRoute({ component: ShellFrame });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        component: ClaimingPage,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme/roadmap'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  const bell = await screen.findByTestId('notification-bell');
  await userEvent.click(bell);
  await waitFor(async () => expect(await entryLabels()).toHaveLength(2));

  act(() => claimTopBarActions());

  expect(await entryLabels()).toHaveLength(2);
  expect(screen.getByTestId('notification-bell')).toBe(bell);
  expect(screen.getByTestId('page-actions').contains(bell)).toBe(false);

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByTestId('inbox-popover')).toBeNull());
  await waitFor(() =>
    expect(
      within(screen.getByTestId('page-actions')).queryByTestId('notification-bell'),
    ).not.toBeNull(),
  );
});

async function pollCounts(): Promise<void> {
  await queryClient.refetchQueries({
    predicate: ({ queryKey }) =>
      queryKey.includes('unread-count') || queryKey.includes('unread-counts'),
  });
  await new Promise<void>((observersNotified) => setTimeout(observersNotified, 0));
}

describe('the unread count poll', () => {
  test('an open inbox lists what arrived once its number goes up, with one read of the list', async () => {
    setInboxUnreadOnly(true);
    onTestFinished(() => setInboxUnreadOnly(false));
    renderBellAt('/acme', []);
    await userEvent.click(await screen.findByTestId('notification-bell'));
    await screen.findByText("You're all caught up!");
    const listReads = api.listRequests.length;
    await pollCounts();
    expect(api.listRequests).toHaveLength(listReads);

    api.items = inboxRow({
      subject: { kind: 'workspace', id: ACME.workspaceId },
      workspaceId: ACME.workspaceId,
      brainId: null,
      title: ACME.name,
      eventName: 'invitation_accepted',
    });
    await pollCounts();
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await waitFor(() => expect(screen.queryByText("You're all caught up!")).toBeNull());
    await pollCounts();
    expect(api.listRequests).toHaveLength(listReads + 1);
  });

  test('a poll while a read marked here is still on its way shows the counts the server answers, not the counts rewritten here, and leaves the open list alone', async () => {
    renderBellAt('/acme', brainEntries());
    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    const { promise: markReadHeld, resolve: releaseMarkRead } = Promise.withResolvers<void>();
    onTestFinished(() => releaseMarkRead());
    api.holdMarkRead = () => markReadHeld;
    await userEvent.click(screen.getByTestId('notification-bell'));
    await waitFor(async () => expect(await entryLabels()).toHaveLength(2));
    const [firstRow] = within(screen.getByTestId('inbox-popover')).getAllByRole('link');
    if (firstRow === undefined) throw new Error('the inbox lists no entries');
    await userEvent.hover(firstRow);
    await userEvent.click(
      within(firstRow.parentElement as HTMLElement).getByRole('button', { name: 'Mark as read' }),
    );
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
    await waitFor(() => expect(api.markReadBodies).toHaveLength(1));
    const listReads = api.listRequests.length;

    await pollCounts();

    await waitFor(() => expect(bellLabel()).toBe('Inbox (2 unread)'));
    expect(api.listRequests).toHaveLength(listReads);
    releaseMarkRead();
    await waitFor(() => expect(bellLabel()).toBe('Inbox (1 unread)'));
  });
});
