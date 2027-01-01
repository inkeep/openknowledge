import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { msg } from '@lingui/core/macro';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, within } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { WorkspaceSettingsPage } from '@/cloud-web/SettingsPages';
import { ShellWorkspaceBell } from '@/cloud-web/ShellWorkspaceBell';
import { useNotificationArrivals } from '@/cloud-web/use-notification-arrivals';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOperation,
  type SettingsApiOptions,
  type SettingsApiWorkspaceSeed,
  withWorkspaceGrants,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { workspaceActiveMembersReadOptions } from '@/lib/data/settings-reads';
import {
  ListedWorkspace,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { i18n } from '@/lib/i18n';
import { controlMinutes } from '@/lib/page-polling.test-helper';
import { notificationKeys, useNotificationsLive } from '@/notifications/notification-queries';
import { inboxRow, personCredit } from '@/notifications/notifications-api.test-helper';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import {
  MOTIONS,
  preferMotion,
  reduceMotionInThisFile,
} from '../../../tests/foundation/preferred-motion.test-helper';
import { expectDialogSays } from '../kit/dialog-answer.test-helper';
import {
  WorkspaceMemberDirectorySection,
  WorkspaceMembersSection,
  type WorkspaceMembersSectionProps,
} from './WorkspaceMembersSection';

reduceMotionInThisFile();

const NOV_9_3PM = new Date(2026, 10, 9, 15).getTime();

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  companyDomains: ['acme.test'],
  members: [
    {
      userId: SETTINGS_API_ACCOUNT.id,
      name: SETTINGS_API_ACCOUNT.name,
      email: SETTINGS_API_ACCOUNT.email,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
  ],
  invitations: [
    {
      kind: 'workspace',
      id: 'inv_from_member',
      email: 'kai@acme.test',
      role: 'member',
      status: 'pending',
      createdAt: '2026-10-21T12:00:00.000Z',
      expiresAt: '2026-11-04T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_expired_from_member',
      email: 'old@acme.test',
      role: 'member',
      status: 'expired',
      createdAt: '2026-10-01T12:00:00.000Z',
      expiresAt: '2026-10-15T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_from_owner',
      email: 'lee@acme.test',
      role: 'admin',
      status: 'pending',
      createdAt: '2026-10-20T12:00:00.000Z',
      expiresAt: '2026-11-03T12:00:00.000Z',
      brains: [],
    },
  ],
  memberSentInvitationIds: ['inv_from_member', 'inv_expired_from_member'],
};

interface MountGate {
  readonly shown: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly show: () => void;
}

function mountGate(): MountGate {
  let shown = false;
  const listeners = new Set<() => void>();
  return {
    shown: () => shown,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    show: () =>
      act(() => {
        shown = true;
        for (const listener of listeners) listener();
      }),
  };
}

function Gated({ gate, children }: { readonly gate: MountGate; readonly children: ReactNode }) {
  return useSyncExternalStore(gate.subscribe, gate.shown) ? children : null;
}

const ALWAYS_SHOWN: MountGate = {
  shown: () => true,
  subscribe: () => () => undefined,
  show: () => undefined,
};

function mountMembers(
  workspace: SettingsApiWorkspaceSeed = ACME,
  gate: MountGate = ALWAYS_SHOWN,
  account: NonNullable<SettingsApiOptions['account']> = SETTINGS_API_ACCOUNT,
  callbacks: Partial<Pick<WorkspaceMembersSectionProps, 'left'>> = {},
) {
  return mountSettingsSection(
    ({ host }) => (
      <Gated gate={gate}>
        <ListedWorkspace
          host={host}
          accountId={SETTINGS_API_ACCOUNT.id}
          workspaceId={workspace.workspaceId}
        >
          {(entry) =>
            (entry.kind === 'team' || entry.kind === 'personal') && (
              <WorkspaceMembersSection
                host={host}
                scope={{
                  layer: 'workspace',
                  accountId: SETTINGS_API_ACCOUNT.id,
                  workspaceId: workspace.workspaceId,
                }}
                entry={entry}
                location={workspace.name}
                companyDomain={account.companyDomain}
                open={() => undefined}
                left={callbacks.left ?? (() => undefined)}
                unavailable={({ retry }) => (
                  <div role="alert">
                    unavailable
                    <Button onClick={retry}>Retry</Button>
                  </div>
                )}
              />
            )
          }
        </ListedWorkspace>
      </Gated>
    ),
    { workspaces: [workspace], account },
  );
}

const SAM_AT_ACME = {
  ...SETTINGS_API_ACCOUNT,
  email: 'sam@acme.test',
  companyDomain: 'acme.test',
};

function domainRequests(fake: SettingsApiFake): unknown[] {
  return fake.requests
    .filter(
      (request) =>
        request.operation === 'workspaces.companyDomains.approve' ||
        request.operation === 'workspaces.companyDomains.remove',
    )
    .map((request) => `${request.method} ${request.params.domain}`);
}

describe('WorkspaceMembersSection: company access', () => {
  test('an owner approves their Google Workspace domain once they confirm, is told why it was not approved, and can remove it again', async () => {
    const h = mountMembers({ ...ACME, companyDomains: [] }, ALWAYS_SHOWN, SAM_AT_ACME);
    expect(await screen.findByRole('heading', { name: 'Company access' })).toBeTruthy();

    await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve acme.test?' });
    expect(dialog.textContent).toContain('People at acme.test can join without an invitation.');
    expect(domainRequests(h.fake)).toEqual([]);
    const approve = () => h.user.click(within(dialog).getByRole('button', { name: 'Approve' }));

    h.fake.failNext('workspaces.companyDomains.approve', { status: 503 });
    const waiting = h.fake.hold('workspaces.companyDomains.approve');
    await approve();
    await waiting.reached;
    expect(within(dialog).getByRole('button', { name: 'Approving' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog', { name: 'Approve acme.test?' })).toBe(dialog);
    waiting.release();
    await expectDialogSays(dialog, "Couldn't approve acme.test. Try again.");
    h.fake.failNext('workspaces.companyDomains.approve', {
      status: 409,
      code: 'COMPANY_DOMAIN_REFUSED',
      data: { domainRefusal: 'school_domain' },
    });
    await approve();
    await expectDialogSays(
      dialog,
      "Not approved: school domains can't be used for company access.",
    );
    h.fake.failNext('workspaces.companyDomains.approve', { answer: 'none', applied: false });
    await approve();
    await expectDialogSays(dialog, "It isn't clear whether acme.test was approved. Try again.");
    expect(screen.queryByRole('button', { name: 'Remove acme.test' })).toBeNull();

    await approve();
    expect(await screen.findByText('acme.test approved')).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const remove = await screen.findByRole('button', { name: 'Remove acme.test' });
    await vi.waitFor(() => expect(document.activeElement).toBe(remove));
    expect(screen.queryByRole('button', { name: 'Approve acme.test' })).toBeNull();
    expect(domainRequests(h.fake)).toEqual(Array(4).fill('PUT acme.test'));

    await h.user.click(remove);
    await h.user.click(
      within(await screen.findByRole('alertdialog', { name: 'Remove acme.test?' })).getByRole(
        'button',
        { name: 'Remove' },
      ),
    );
    const again = await screen.findByRole('button', { name: 'Approve acme.test' });
    expect(screen.getByRole('heading', { name: 'Company access' })).toBeTruthy();
    await vi.waitFor(() => expect(document.activeElement).toBe(again));
    expect(h.fake.violations).toEqual([]);
  });

  test('each approved domain says who approved it and when, and an approvable domain says it is yours', async () => {
    const h = mountMembers({ ...ACME, companyDomains: ['beta.test'] }, ALWAYS_SHOWN, SAM_AT_ACME);
    const section = await screen.findByRole('region', { name: 'Company access' });
    expect(
      await within(section).findByText(/^Approved by Ana · (Sep 30|Oct 1)(, 2026)?$/),
    ).toBeTruthy();
    expect(within(section).getByText('Your Google Workspace domain')).toBeTruthy();
    expect(section.textContent).toContain(
      'People with a Google Workspace account at an approved domain can join this workspace as members, without an invitation. Members at an approved domain can also invite others from the same domain.',
    );
    await h.settled();
    expect(h.fake.violations).toEqual([]);
  });

  test.each(
    MOTIONS.flatMap((motion) => [
      { motion, change: 'Approve', next: 'Remove', companyDomains: [] },
      { motion, change: 'Remove', next: 'Approve', companyDomains: ['acme.test'] },
    ]),
  )(
    '$change puts keyboard focus on $next without waiting for the domains to be read again, and it stays there (motion: $motion)',
    async ({ motion, change, next, companyDomains }) => {
      await preferMotion(motion);
      const h = mountMembers({ ...ACME, companyDomains }, ALWAYS_SHOWN, SAM_AT_ACME);
      await h.user.click(await screen.findByRole('button', { name: `${change} acme.test` }));
      const dialog = await screen.findByRole('alertdialog', { name: `${change} acme.test?` });
      const reread = h.fake.hold('workspaces.companyDomains.list', { phase: 'request' });
      onTestFinished(() => reread.release());
      await h.user.click(within(dialog).getByRole('button', { name: change }));
      await reread.reached;

      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      const button = screen.getByRole('button', { name: `${next} acme.test` });
      await vi.waitFor(() => expect(button).toHaveFocus());

      h.fake.replaceEveryAnswer('workspaces.companyDomains.list', {
        items: [...(change === 'Approve' ? ['acme.test'] : []), 'beta.test'].map((domain) => ({
          domain,
          approvedBy: { ...SETTINGS_API_ACCOUNT, image: null },
          approvedAt: '2026-11-02T00:00:00.000Z',
        })),
        nextCursor: null,
      });
      reread.release();
      await screen.findByRole('button', { name: 'Remove beta.test' });
      expect(button).toHaveFocus();
      expect(screen.queryByRole('button', { name: `${change} acme.test` })).toBeNull();
    },
  );

  test('a newly approved domain takes its place in the list before the domains are read again', async () => {
    const h = mountMembers({ ...ACME, companyDomains: ['beta.test'] }, ALWAYS_SHOWN, SAM_AT_ACME);
    await h.user.click(await screen.findByRole('button', { name: 'Approve acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Approve acme.test?' });
    const reread = h.fake.hold('workspaces.companyDomains.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    await h.user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await reread.reached;
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    const section = screen.getByRole('region', { name: 'Company access' });
    expect(
      within(section)
        .getAllByRole('button', { name: /^Remove / })
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Remove acme.test', 'Remove beta.test']);
  });

  test.each([
    { change: 'Approve', operation: 'approve', companyDomains: [], refusal: 'Not approved' },
    {
      change: 'Remove',
      operation: 'remove',
      companyDomains: ['acme.test'],
      refusal: 'Not removed',
    },
  ] as const)(
    '$change refused because you lost access closes the dialog and says why',
    async ({ change, operation, companyDomains, refusal }) => {
      const h = mountMembers({ ...ACME, companyDomains }, ALWAYS_SHOWN, SAM_AT_ACME);
      h.fake.failNext(`workspaces.companyDomains.${operation}`, { status: 403 });
      await h.user.click(await screen.findByRole('button', { name: `${change} acme.test` }));
      const dialog = await screen.findByRole('alertdialog', { name: `${change} acme.test?` });

      await h.user.click(within(dialog).getByRole('button', { name: change }));

      expect(
        await screen.findByRole('dialog', {
          name: `${refusal}: you can't change company access for this workspace.`,
        }),
      ).toBeTruthy();
      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    },
  );

  test('members wait for company access before becoming interactive, and it stays hidden with no domain approved and none to approve', async () => {
    const gate = mountGate();
    const h = mountMembers({ ...ACME, companyDomains: [] }, gate);
    const loading = h.fake.hold('workspaces.companyDomains.list');
    gate.show();
    await loading.reached;

    await vi.waitFor(() => {
      expect(
        h.queries.getQueryState(
          settingsKeys(SETTINGS_API_ACCOUNT.id).workspaceRoster(ACME.workspaceId),
        )?.status,
      ).toBe('success');
      expect(
        h.queries.getQueryState(
          settingsKeys(SETTINGS_API_ACCOUNT.id).workspaceInvitations(ACME.workspaceId),
        )?.status,
      ).toBe('success');
    });
    expect(screen.queryByRole('searchbox', { name: 'Find a member' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
    loading.release();

    expect(await screen.findByRole('table', { name: 'Members' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
  });

  test('company access loads while the member list is still pending', async () => {
    const gate = mountGate();
    const h = mountMembers(ACME, gate);
    const members = h.fake.hold('workspaces.members.list');
    const domains = h.fake.hold('workspaces.companyDomains.list');
    gate.show();
    await members.reached;

    await vi.waitFor(() =>
      expect(requestsFor(h.fake, 'workspaces.companyDomains.list')).toHaveLength(1),
    );
    expect(screen.queryByRole('searchbox', { name: 'Find a member' })).toBeNull();
    domains.release();
    members.release();

    expect(await screen.findByRole('button', { name: 'Remove acme.test' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Members' })).toBeTruthy();
  });

  test('a personal workspace does not wait for or request company access', async () => {
    const h = mountMembers({ ...ACME, kind: 'personal' });
    expect(await screen.findByRole('table', { name: 'Members' })).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.companyDomains.list')).toEqual([]);
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
  });

  test('refreshing the approved domains preserves the member search and its position', async () => {
    const h = mountMembers(ACME);
    const search = await screen.findByRole('searchbox', { name: 'Find a member' });
    expect(search, 'a report’s screenshot leaves these words out').toHaveAttribute(
      'data-bug-report-draft',
    );
    await h.user.fill(search, 'Ana');
    const top = search.getBoundingClientRect().top;
    const loading = h.fake.hold('workspaces.companyDomains.list');
    const refreshed = h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).workspaceCompanyDomains(ACME.workspaceId),
    });
    await loading.reached;

    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
    expect(search.getBoundingClientRect().top).toBe(top);
    loading.release();
    await refreshed;

    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
    expect(search.getBoundingClientRect().top).toBe(top);
    expect(search).toHaveValue('Ana');
  });

  test('removing the last domain warns that invitations members sent are canceled, says why it was not removed, and they leave the list with it', async () => {
    const h = mountMembers();
    expect(await screen.findByText('kai@acme.test')).toBeTruthy();

    await h.user.click(await screen.findByRole('button', { name: 'Remove acme.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove acme.test?' });
    expect(dialog.textContent).toContain(
      "New people at acme.test will need an invitation to join. No one is removed. Members' pending invitations to acme.test are canceled.",
    );
    const remove = () => h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    h.fake.failNext('workspaces.companyDomains.remove', { status: 503 });
    await remove();
    await expectDialogSays(dialog, "Couldn't remove acme.test. Try again.");
    h.fake.failNext('workspaces.companyDomains.remove', { answer: 'none', applied: false });
    await remove();
    await expectDialogSays(dialog, "It isn't clear whether acme.test was removed. Try again.");
    expect(screen.getByText('kai@acme.test')).toBeTruthy();

    await remove();
    expect(await screen.findByText('acme.test removed')).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(domainRequests(h.fake)).toEqual(Array(3).fill('DELETE acme.test'));
    expect(screen.queryByRole('heading', { name: 'Company access' })).toBeNull();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a member' })),
    );
    await vi.waitFor(() => expect(screen.queryByText('kai@acme.test')).toBeNull());
    expect(screen.getByText('lee@acme.test')).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test('removing one of several domains warns only about invitations to that domain', async () => {
    const h = mountMembers({ ...ACME, companyDomains: ['acme.test', 'beta.test'] });
    await h.user.click(await screen.findByRole('button', { name: 'Remove beta.test' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove beta.test?' });

    expect(dialog.textContent).toContain(
      "New people at beta.test will need an invitation to join. No one is removed. Members' pending invitations to beta.test are canceled.",
    );
    expect(dialog.textContent).not.toContain('acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(domainRequests(h.fake)).toEqual([]);
  });

  test('when the approved domains cannot be read, the section says so and retries', async () => {
    const gate = mountGate();
    const h = mountMembers(ACME, gate);
    h.fake.failNext('workspaces.companyDomains.list', { status: 403 });
    gate.show();

    const problem = await screen.findByRole('alert');
    expect(problem.textContent).toBe("Couldn't load the approved company domains.");
    const search = screen.getByRole('searchbox', { name: 'Find a member' });
    await h.user.fill(search, 'Ana');
    const loading = h.fake.hold('workspaces.companyDomains.list');
    await h.user.click(screen.getByRole('button', { name: 'Try again' }));
    await loading.reached;

    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
    loading.release();

    expect(await screen.findByRole('button', { name: 'Remove acme.test' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('searchbox', { name: 'Find a member' })).toBe(search);
    expect(search).toHaveValue('Ana');
  });
});

const DIRECTORY: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  members: [
    {
      userId: SETTINGS_API_ACCOUNT.id,
      name: SETTINGS_API_ACCOUNT.name,
      email: SETTINGS_API_ACCOUNT.email,
      role: 'owner',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_maya',
      name: 'Maya Chen',
      email: 'maya@acme.test',
      role: 'admin',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_priya',
      name: 'Priya Rao',
      email: 'priya@acme.test',
      role: 'member',
      status: 'active',
      removedAt: null,
    },
    {
      userId: 'user_gone',
      name: 'Gone Person',
      email: 'gone@acme.test',
      role: 'member',
      status: 'removed',
      removedAt: '2026-10-01T00:00:00.000Z',
    },
  ],
  invitations: [
    {
      kind: 'workspace',
      id: 'inv_lee',
      email: 'lee@acme.test',
      role: 'admin',
      status: 'pending',
      createdAt: '2026-10-20T12:00:00.000Z',
      expiresAt: '2026-11-03T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_old',
      email: 'old@elsewhere.test',
      role: 'member',
      status: 'expired',
      createdAt: '2026-09-01T12:00:00.000Z',
      expiresAt: '2026-09-15T12:00:00.000Z',
      brains: [],
    },
    {
      kind: 'workspace',
      id: 'inv_done',
      email: 'joined@acme.test',
      role: 'member',
      status: 'accepted',
      createdAt: '2026-09-01T12:00:00.000Z',
      expiresAt: '2026-09-15T12:00:00.000Z',
      brains: [],
    },
  ],
};

function shownRows(): string[] {
  return within(screen.getByRole('table', { name: 'Members' }))
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.textContent ?? '');
}

function mountMembersPage(workspace: SettingsApiWorkspaceSeed, component = () => <Outlet />) {
  const root = createRootRoute({ component });
  const settings = createRoute({
    getParentRoute: () => root,
    path: '/$workspace/~/settings/$',
    component: function SettingsAt() {
      const { workspace, _splat } = settings.useParams();
      return <WorkspaceSettingsPage alias={workspace} sectionId={_splat} />;
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([
      settings,
      createRoute({ getParentRoute: () => root, path: '/$workspace', component: () => null }),
    ]),
    history: createMemoryHistory({ initialEntries: [`/${workspace.alias}/~/settings/members`] }),
  });
  const harness = mountSettingsSection(() => <RouterProvider router={router} />, {
    workspaces: [workspace],
  });
  return { harness, router };
}

function restoreViewportAfterTest() {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
}

async function addAppStylesheet() {
  const stylesheet = document.createElement('style');
  document.head.append(stylesheet);
  onTestFinished(() => stylesheet.remove());
  stylesheet.textContent = await commands.buildAppStylesheet();
}

async function resizeViewport(width: number, signal: AbortSignal) {
  signal.throwIfAborted();
  await page.viewport(width, 1100);
  signal.throwIfAborted();
}

function textBox(element: HTMLElement, text: string): DOMRect {
  const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
  if (!(node instanceof Text)) throw new Error(`Missing text: ${text}`);
  const start = node.data.indexOf(text);
  if (start < 0) throw new Error(`Missing text: ${text}`);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + text.length);
  return range.getBoundingClientRect();
}

function visibleArea(element: HTMLElement): {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
} {
  let left = 0;
  let right = window.innerWidth;
  let top = Number.NEGATIVE_INFINITY;
  let bottom = Number.POSITIVE_INFINITY;
  for (let el: HTMLElement | null = element; el; el = el.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    if (overflowX !== 'visible') {
      const clipLeft = box.left + el.clientLeft;
      left = Math.max(left, clipLeft);
      right = Math.min(right, clipLeft + el.clientWidth);
    }
    if (overflowY !== 'visible') {
      const clipTop = box.top + el.clientTop;
      top = Math.max(top, clipTop);
      bottom = Math.min(bottom, clipTop + el.clientHeight);
    }
  }
  return { left, right, top, bottom };
}

function expectWholeTextVisible(element: HTMLElement, text: string, label: string) {
  const box = textBox(element, text);
  const visible = visibleArea(element);
  expect(box.width, label).toBeGreaterThan(0);
  expect.soft(box.left, label).toBeGreaterThanOrEqual(visible.left);
  expect.soft(box.right, label).toBeLessThanOrEqual(visible.right);
  expect.soft(box.top, `${label} top`).toBeGreaterThanOrEqual(visible.top);
  expect.soft(box.bottom, `${label} bottom`).toBeLessThanOrEqual(visible.bottom);
}

function overlaps(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function contentBox(cell: HTMLElement): { readonly left: number; readonly right: number } {
  const box = cell.getBoundingClientRect();
  const style = getComputedStyle(cell);
  return {
    left: box.left + Number.parseFloat(style.paddingLeft),
    right: box.right - Number.parseFloat(style.paddingRight),
  };
}

describe('WorkspaceMembersSection: the members list', () => {
  test('keeps an invitation’s address, status and role readable and apart on a phone, in every language', async ({
    signal,
  }) => {
    restoreViewportAfterTest();
    onTestFinished(() =>
      act(() => {
        void dynamicActivate(FALLBACK_LOCALE);
      }),
    );
    for (const locale of SUPPORTED_LOCALES) {
      await dynamicActivate(locale);
      signal.throwIfAborted();
    }
    await dynamicActivate(FALLBACK_LOCALE);
    await addAppStylesheet();
    await resizeViewport(320, signal);
    mountMembersPage(DIRECTORY);
    await screen.findByText('old@elsewhere.test');

    for (const locale of SUPPORTED_LOCALES) {
      signal.throwIfAborted();
      act(() => i18n.activate(locale));
      await document.fonts.ready;
      for (const [address, status, role] of [
        ['lee@acme.test', msg`Invited`, msg`Admin`],
        ['old@elsewhere.test', msg`Expired`, msg`Member`],
      ] as const) {
        const row = within(memberRow(address));
        const statusText = i18n._(status);
        const roleText = i18n._(role);
        const label = `${locale} ${statusText}`;
        const email = row.getByText(address);
        const statusTag = row.getByText(statusText, { exact: true });
        const roleLabel = row.getByText(roleText, { exact: true });
        const nameCell = email.closest('td');
        const roleCell = roleLabel.closest('td');
        if (nameCell === null || roleCell === null) throw new Error(`${address} has no cells`);
        expect(statusTag.closest('td'), label).toBe(roleCell);
        for (const [element, text, cell] of [
          [email, address, contentBox(nameCell)],
          [statusTag, statusText, contentBox(roleCell)],
        ] as const) {
          const box = textBox(element, text);
          expect(box.width, label).toBeGreaterThan(0);
          expect.soft(box.left, `${label}: ${text}`).toBeGreaterThanOrEqual(cell.left);
          expect.soft(box.right, `${label}: ${text}`).toBeLessThanOrEqual(cell.right);
          expectWholeTextVisible(element, text, `${label}: ${text}`);
        }
        expectWholeTextVisible(roleLabel, roleText, `${label}: ${roleText}`);
        expect
          .soft(
            overlaps(textBox(statusTag, statusText), textBox(roleLabel, roleText)),
            `${label} over the role`,
          )
          .toBe(false);
      }
    }
  });

  test('keeps the address readable on a phone when a re-invitation shows a former member’s name', async ({
    signal,
  }) => {
    restoreViewportAfterTest();
    await addAppStylesheet();
    await resizeViewport(320, signal);
    mountMembersPage({
      ...DIRECTORY,
      invitations: [
        {
          kind: 'workspace',
          id: 'inv_returning',
          email: 'gone@acme.test',
          role: 'member',
          status: 'expired',
          createdAt: '2026-10-02T12:00:00.000Z',
          expiresAt: '2026-11-01T12:00:00.000Z',
          brains: [],
        },
      ],
    });

    const row = within(await screen.findByRole('row', { name: /Gone Person/ }));
    expect(row.getByText('Expired', { exact: true })).toBeVisible();
    await document.fonts.ready;
    expectWholeTextVisible(
      row.getByText(/gone@acme\.test/),
      'gone@acme.test',
      'visible identifying email in the named row',
    );
  });

  test('on a wide screen lists active members with your own row first and tagged, then open invites with their state, dates and role, then people who left marked Deactivated', async ({
    signal,
  }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: NOV_9_3PM });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    restoreViewportAfterTest();
    await resizeViewport(1440, signal);
    mountMembers(DIRECTORY);

    await screen.findByRole('table', { name: 'Members' });
    const rows = shownRows();
    expect(rows).toHaveLength(6);
    expect(rows[0]).toContain(SETTINGS_API_ACCOUNT.email);
    expect(rows[0]).toContain('You');
    expect(rows[3]).toContain('lee@acme.test');
    expect(rows[3]).toContain('Invited');
    expect(rows[3]).toContain('Invited Oct 20 · Expires Nov 3');
    expect(rows[3]).toContain('Admin');
    expect(rows[4]).toContain('old@elsewhere.test');
    expect(rows[4]).toContain('Expired');
    expect(rows[4]).toContain('Invited Sep 1 · Expired Sep 15');
    expect(rows[5]).toContain('Gone PersonDeactivated');
    expect(rows[5]).toContain('gone@acme.test');
    expect(
      within(memberRow('Gone Person')).getByRole('button', {
        name: 'More actions for Gone Person',
      }),
    ).toBeTruthy();
    expect(rows.join('\n')).not.toContain('joined@acme.test');
  });

  test('an invite row says when it was sent and when it expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: NOV_9_3PM });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const invite = (email: string, createdAt: string, expiresAt: string, expired = false) => ({
      kind: 'workspace' as const,
      id: `inv_${email}`,
      email,
      role: 'member' as const,
      status: expired ? ('expired' as const) : ('pending' as const),
      createdAt,
      expiresAt,
      brains: [],
    });
    mountMembers({
      ...ACME,
      memberSentInvitationIds: [],
      invitations: [
        invite('fresh@acme.test', '2026-11-03T12:00:00.000Z', '2026-12-03T12:00:00.000Z'),
        invite('older-lifetime@acme.test', '2026-10-31T12:00:00.000Z', '2026-11-14T12:00:00.000Z'),
        invite('lapsed@acme.test', '2025-12-20T12:00:00.000Z', '2026-01-19T12:00:00.000Z', true),
      ],
    });

    await screen.findByRole('table', { name: 'Members' });
    const detail = (email: string) => {
      const text = memberRow(email).textContent ?? '';
      return text.slice(text.search(/Invited /));
    };
    expect(detail('fresh@acme.test')).toMatch(/^Invited Nov 3 · Expires Dec 3/);
    expect(detail('older-lifetime@acme.test')).toMatch(/^Invited Oct 31 · Expires Nov 14/);
    expect(detail('lapsed@acme.test')).toMatch(/^Invited Dec 20, 2025 · Expired Jan 19/);
  });

  test('search narrows members and invites by name or email together, and says when nobody matches', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      members: (DIRECTORY.members ?? []).map((member) =>
        member.userId === 'user_maya' ? { ...member, name: 'Maya Chén' } : member,
      ),
    });
    await screen.findByRole('table', { name: 'Members' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Company access' })).toBeNull(),
    );
    const search = screen.getByRole('searchbox', { name: 'Find a member' });

    await h.user.fill(search, 'CHEN');
    expect(shownRows()).toEqual([expect.stringContaining('maya@acme.test')]);

    await h.user.fill(search, 'acme.test');
    expect(shownRows()).toEqual([
      expect.stringContaining('maya@acme.test'),
      expect.stringContaining('priya@acme.test'),
      expect.stringContaining('lee@acme.test'),
      expect.stringContaining('gone@acme.test'),
    ]);

    await h.user.fill(search, 'elsewhere');
    expect(shownRows()).toEqual([expect.stringContaining('old@elsewhere.test')]);

    await h.user.fill(search, 'zzz');
    expect(screen.getAllByRole('status').map((status) => status.textContent)).toContain(
      'No matching members',
    );
    expect(screen.queryByRole('table')).toBeNull();
  });

  test('a person whose membership status this version does not know stays listed and searchable, with nothing to change', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      members: [
        ...(DIRECTORY.members ?? []),
        {
          userId: 'user_kim',
          name: 'Kim Park',
          email: 'kim@acme.test',
          role: 'member',
          status: 'suspended',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          decisions: {
            capabilities: {
              changeRole: {
                allowed: true,
                reasons: [],
                assignableRoles: ['owner', 'admin', 'member'],
              },
              remove: { allowed: true, reasons: [] },
            },
          },
        },
      ],
    });
    await screen.findByRole('table', { name: 'Members' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Company access' })).toBeNull(),
    );

    await h.user.fill(screen.getByRole('searchbox', { name: 'Find a member' }), 'kim@acme.test');

    expect(shownRows()).toEqual([expect.stringContaining('kim@acme.test')]);
    const rows = within(screen.getByRole('table', { name: 'Members' }))
      .getAllByRole('row')
      .slice(1)
      .map((row) => ({
        role: within(row).getAllByRole('cell')[1]?.textContent,
        actions: within(row).queryAllByRole('button').length,
      }));
    expect(rows).toEqual([{ role: 'Member', actions: 0 }]);
  });

  test('a member whose only assignable role this version does not know shows their role without a menu', async () => {
    mountMembers({
      ...DIRECTORY,
      members: (DIRECTORY.members ?? []).map((member) =>
        member.userId === 'user_priya'
          ? {
              ...member,
              decisions: {
                capabilities: {
                  changeRole: { allowed: true, reasons: [], assignableRoles: ['billing'] },
                  remove: { allowed: true, reasons: [] },
                },
              },
            }
          : member,
      ),
    });

    await screen.findByRole('button', { name: 'Admin, role for Maya Chen' });
    expect(screen.queryByRole('button', { name: 'Member, role for Priya Rao' })).toBeNull();
    expect(within(memberRow('Priya Rao')).getByText('Member')).toBeTruthy();
  });

  test('a member whose role this version does not know has a role menu named for them alone', async () => {
    mountMembers({
      ...DIRECTORY,
      members: [
        ...(DIRECTORY.members ?? []),
        {
          userId: 'user_kim',
          name: 'Kim Park',
          email: 'kim@acme.test',
          role: 'billing',
          status: 'active',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          decisions: {
            capabilities: {
              changeRole: { allowed: true, reasons: [], assignableRoles: ['member'] },
              remove: { allowed: true, reasons: [] },
            },
          },
        },
      ],
    });
    await screen.findByRole('button', { name: 'Admin, role for Maya Chen' });

    expect(
      within(memberRow('Kim Park')).getByRole('button', { name: 'Role for Kim Park' }),
    ).toBeTruthy();
  });

  test('a reader the server refuses the list to sees the unavailable state, which stays without another read', async () => {
    const minute = controlMinutes();
    const h = mountMembers({ ...DIRECTORY, role: 'member' });

    const unavailable = await screen.findByRole('alert');
    expect(unavailable.textContent).toContain('unavailable');
    expect(screen.queryByRole('table')).toBeNull();
    const reads = () => requestsFor(h.fake, 'workspaces.members.list').length;
    const before = reads();

    await minute();

    expect(reads()).toBe(before);
    expect(unavailable).toBeInTheDocument();
  });

  test('shows who joined while the page stays open, and leaves an invitation that is being typed alone', async () => {
    const minute = controlMinutes();
    const h = mountMembers(DIRECTORY);
    const table = await screen.findByRole('table', { name: 'Members' });
    expect(within(table).queryByRole('button', { name: 'Member, role for Jo Park' })).toBeNull();
    await h.user.click(screen.getByRole('button', { name: 'Invite' }));
    const field = inviteField(await screen.findByRole('dialog'));
    await h.user.fill(field, 'tess@');
    h.fake.members.set(DIRECTORY.workspaceId, [...(DIRECTORY.members ?? []), JO]);
    h.fake.invitations.set(DIRECTORY.workspaceId, []);

    await minute();

    const joined = { name: 'Member, role for Jo Park', hidden: true };
    expect(await within(table).findByRole('button', joined)).toBeInTheDocument();
    await vi.waitFor(() => expect(table).not.toMatchTextContent('Invited'));
    expect(field).toHaveFocus();
    expect(field).toHaveValue('tess@');
  });

  test('the invites list failing on its own still shows the unavailable state', async () => {
    const gate = mountGate();
    const h = mountMembers(DIRECTORY, gate);
    h.fake.failNext('workspaces.invitations.list', { status: 403 });
    gate.show();

    expect((await screen.findByRole('alert')).textContent).toContain('unavailable');
    expect(screen.queryByRole('table')).toBeNull();
  });
});

const JO = {
  userId: 'user_jo',
  name: 'Jo Park',
  email: 'jo@acme.test',
  role: 'member',
  status: 'active',
  removedAt: null,
} as const;

const AS_MEMBER: SettingsApiWorkspaceSeed = {
  ...DIRECTORY,
  role: 'member',
  members: (DIRECTORY.members ?? []).map((person) =>
    person.userId === SETTINGS_API_ACCOUNT.id ? { ...person, role: 'member' } : person,
  ),
};

function mountDirectory(
  workspace: SettingsApiWorkspaceSeed = AS_MEMBER,
  gate = ALWAYS_SHOWN,
  callbacks: Partial<Pick<WorkspaceMembersSectionProps, 'left'>> = {},
  options: Omit<SettingsApiOptions, 'workspaces'> = {},
) {
  return mountSettingsSection(
    ({ host }) => (
      <Gated gate={gate}>
        <ListedWorkspace
          host={host}
          accountId={SETTINGS_API_ACCOUNT.id}
          workspaceId={workspace.workspaceId}
        >
          {(entry) =>
            (entry.kind === 'team' || entry.kind === 'personal') && (
              <WorkspaceMemberDirectorySection
                host={host}
                scope={{
                  layer: 'workspace',
                  accountId: SETTINGS_API_ACCOUNT.id,
                  workspaceId: workspace.workspaceId,
                }}
                entry={entry}
                left={callbacks.left ?? (() => undefined)}
                unavailable={({ retry }) => (
                  <div role="alert">
                    unavailable
                    <Button onClick={retry}>Retry</Button>
                  </div>
                )}
              />
            )
          }
        </ListedWorkspace>
      </Gated>
    ),
    { ...options, workspaces: [workspace] },
  );
}

describe("WorkspaceMemberDirectorySection: a member's view of Members", () => {
  test('a member can leave from their own row, and only their own row offers it', async () => {
    const left = vi.fn();
    const h = mountDirectory(AS_MEMBER, ALWAYS_SHOWN, { left });
    await screen.findByRole('table', { name: 'Members' });
    expect(screen.queryByRole('button', { name: 'More actions for Priya Rao' })).toBeNull();

    await h.user.click(
      screen.getByRole('button', { name: `More actions for ${SETTINGS_API_ACCOUNT.name}` }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Leave workspace' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await vi.waitFor(() => expect(left).toHaveBeenCalledTimes(1));
    expect(requestsFor(h.fake, 'workspaces.leave')).toHaveLength(1);
    expect(await screen.findByRole('dialog', { name: 'You left Acme' })).toBeTruthy();
  });

  test('shows who joined while the page stays open', async () => {
    const minute = controlMinutes();
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    h.fake.members.set(AS_MEMBER.workspaceId, [...(AS_MEMBER.members ?? []), JO]);

    await minute();

    expect(await screen.findByRole('row', { name: /jo@acme.test/ })).toBeVisible();
  });

  test('shows no role for a workspace role this version does not know', async () => {
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    h.fake.replaceEveryAnswer('workspaces.members.list', {
      items: [
        {
          user: {
            id: SETTINGS_API_ACCOUNT.id,
            name: SETTINGS_API_ACCOUNT.name,
            email: SETTINGS_API_ACCOUNT.email,
            image: null,
          },
          role: 'member',
          status: 'active',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          capabilities: {
            changeRole: { allowed: false, reasons: ['insufficient_role'], assignableRoles: [] },
            remove: { allowed: false, reasons: ['insufficient_role'] },
          },
        },
        {
          user: {
            id: 'user_kim_0000000000000000000000000',
            name: 'Kim',
            email: 'kim@acme.test',
            image: null,
          },
          role: 'billing',
          status: 'active',
          removedAt: null,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:00:00.000Z',
          capabilities: {
            changeRole: { allowed: false, reasons: ['insufficient_role'], assignableRoles: [] },
            remove: { allowed: false, reasons: ['insufficient_role'] },
          },
        },
      ],
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    await vi.waitFor(() => expect(shownRows().join('\n')).toContain('kim@acme.test'));
    const roleOf = (name: string) => within(memberRow(name)).getAllByRole('cell')[1]?.textContent;
    expect(roleOf(SETTINGS_API_ACCOUNT.name)).toBe('Member');
    expect(roleOf('Kim')).toBe('');
  });

  test('lists the active members and their roles with your own row first, and nothing to change but leaving', async () => {
    const h = mountDirectory();

    await screen.findByRole('table', { name: 'Members' });
    const rows = shownRows();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain(SETTINGS_API_ACCOUNT.email);
    expect(rows[0]).toContain('You');
    expect(rows[0]).toContain('Member');
    expect(rows[1]).toContain('maya@acme.test');
    expect(rows[1]).toContain('Admin');
    expect(rows[2]).toContain('priya@acme.test');
    expect(rows[2]).toContain('Member');
    expect(rows.join('\n')).not.toContain('gone@acme.test');
    expect(rows.join('\n')).not.toContain('lee@acme.test');
    expect(
      screen
        .queryAllByRole('button', { name: /More actions|Invite/ })
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual([`More actions for ${SETTINGS_API_ACCOUNT.name}`]);
    await h.settled();
    expect(
      requestsFor(h.fake, 'workspaces.members.list').map((request) => request.params.status),
    ).toEqual(['active']);
    expect(requestsFor(h.fake, 'workspaces.invitations.list')).toEqual([]);
    expect(requestsFor(h.fake, 'workspaces.companyDomains.list')).toEqual([]);
  });

  test('search narrows the list by name or email, and a search that matches nobody says so', async () => {
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    const search = screen.getByRole('searchbox', { name: 'Find a member' });

    await h.user.fill(search, 'CHEN');
    expect(shownRows()).toEqual([expect.stringContaining('maya@acme.test')]);

    await h.user.fill(search, 'zzz');
    expect(screen.getAllByRole('status').map((status) => status.textContent)).toContain(
      'No matching members',
    );
    expect(screen.queryByRole('table')).toBeNull();
  });

  test('a failed read shows the unavailable state, and retrying lists the members', async () => {
    const gate = mountGate();
    const h = mountDirectory(AS_MEMBER, gate);
    h.fake.failNext('workspaces.members.list', { status: 403 });
    gate.show();

    const problem = await screen.findByRole('alert');
    expect(problem.textContent).toContain('unavailable');
    await h.user.click(within(problem).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('table', { name: 'Members' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a loaded directory keeps its rows and an open Leave confirmation when a refresh answers that a permission change is pending', async () => {
    retryReadsAtOnce();
    const h = mountDirectory();
    await screen.findByRole('table', { name: 'Members' });
    await h.user.click(
      screen.getByRole('button', { name: `More actions for ${SETTINGS_API_ACCOUNT.name}` }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Leave workspace' }));
    await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    const readsBefore = requestsFor(h.fake, 'workspaces.members.list').length;
    onTestFinished(
      h.fake.failEvery('workspaces.members.list', {
        status: 503,
        data: { reason: 'membership_pending', retryable: true },
      }),
    );

    await h.queries.invalidateQueries({
      queryKey: workspaceActiveMembersReadOptions(async () => h.host, {
        accountId: SETTINGS_API_ACCOUNT.id,
        workspaceId: AS_MEMBER.workspaceId,
      }).queryKey,
    });

    expect(requestsFor(h.fake, 'workspaces.members.list').length).toBeGreaterThan(readsBefore);
    expect(await screen.findByText(PENDING_MEMBER_EXPLANATION)).toBeVisible();
    const dialog = screen.getByRole('alertdialog', { name: 'Leave Acme?' });
    expect(screen.getByRole('table', { name: 'Members', hidden: true })).toBeVisible();

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(shownRows()).toHaveLength(3);
    expect(screen.getByText(PENDING_MEMBER_EXPLANATION)).toBeVisible();
  });

  test('a loaded directory clears the pending explanation by itself and keeps its rows once a pending refresh settles', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = mountDirectory();
    const advance = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
    };
    await vi.waitFor(async () => {
      await advance();
      expect(shownRows()).toHaveLength(3);
    });
    const settlePending = h.fake.failEvery('workspaces.members.list', {
      status: 503,
      data: { reason: 'membership_pending', retryable: true },
    });
    onTestFinished(settlePending);
    void h.queries.invalidateQueries({
      queryKey: workspaceActiveMembersReadOptions(async () => h.host, {
        accountId: SETTINGS_API_ACCOUNT.id,
        workspaceId: AS_MEMBER.workspaceId,
      }).queryKey,
    });
    await vi.waitFor(async () => {
      await advance();
      expect(screen.getByText(PENDING_MEMBER_EXPLANATION)).toBeVisible();
    });
    expect(shownRows()).toHaveLength(3);

    settlePending();
    const readsAtSettlement = requestsFor(h.fake, 'workspaces.members.list').length;
    await vi.waitFor(async () => {
      await advance();
      expect(requestsFor(h.fake, 'workspaces.members.list').length).toBeGreaterThan(
        readsAtSettlement,
      );
      expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
    });
    expect(screen.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(shownRows()).toHaveLength(3);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('WorkspaceMembersSection: returning members', () => {
  test.each(['', '  GONE@ACME.TEST  ', 'Gone Person'])(
    'shows a returning invitation email once and keeps its dates for name %j',
    async (name) => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: NOV_9_3PM });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const h = mountMembers({
        ...DIRECTORY,
        members: DIRECTORY.members?.map((member) =>
          member.userId === 'user_gone' ? { ...member, name } : member,
        ),
        invitations: [
          {
            kind: 'workspace',
            id: 'inv_returning',
            email: 'gone@acme.test',
            role: 'member',
            status: 'pending',
            createdAt: '2026-10-20T12:00:00.000Z',
            expiresAt: '2026-11-03T12:00:00.000Z',
            brains: [],
          },
        ],
      });
      await screen.findByRole('table', { name: 'Members' });
      await h.settled();
      const row = screen.getByRole('row', { name: /gone@acme\.test/i });
      const cell = within(row).getAllByRole('cell')[0];
      expect(cell?.textContent?.match(/gone@acme\.test/gi)).toHaveLength(1);
      expect(within(row).getByText(/Invited Oct 20 · Expires Nov 3/)).toBeVisible();
      if (name === 'Gone Person') expect(within(row).getByText(name)).toBeVisible();
    },
  );

  test('a fresh invitation replaces the deactivated row, stays searchable by name, and cancellation restores it', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await h.user.click(screen.getByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.fill(inviteField(dialog), 'Gone@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await screen.findByRole('dialog', { name: 'Invite sent to Gone@acme.test' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await screen.findByRole('row', { name: /Gone Person.*Invited/ });
    const returningRows = () => shownRows().filter((row) => /gone@acme.test/i.test(row));
    await vi.waitFor(() => expect(returningRows()).toHaveLength(1));
    expect(returningRows()[0]).toMatch(/Gone Person.*Invited/);
    expect(returningRows()[0]).not.toContain('Deactivated');

    await h.user.fill(screen.getByRole('searchbox', { name: 'Find a member' }), 'Gone Person');
    expect(returningRows()).toHaveLength(1);
    await openRowAction(h, 'Gone Person', 'Cancel invitation');
    const cancel = await screen.findByRole('alertdialog', {
      name: 'Cancel the invitation for gone@acme.test?',
    });
    await h.user.click(within(cancel).getByRole('button', { name: 'Cancel invitation' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(returningRows()).toHaveLength(1);
    await vi.waitFor(() => expect(returningRows()[0]).toContain('Deactivated'));
  });

  test('Invite again opens the existing form and returns focus to search after the row becomes invited', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await openRowAction(h, 'Gone Person', 'Invite again');
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(
      within(invitee(dialog, 'gone@acme.test')).getByRole('combobox', {
        name: 'Workspace role for gone@acme.test',
      }),
    ).toHaveTextContent('Member');
    expect(dialog).toHaveAccessibleDescription(
      "They'll regain workspace access after accepting this invitation.",
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await screen.findByRole('dialog', { name: 'Invite sent to gone@acme.test' });
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() => {
      const rows = shownRows().filter((row) => row.includes('gone@acme.test'));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(/Gone Person.*Invited/);
      expect(rows[0]).not.toContain('Deactivated');
    });
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a member' })),
    );
  });

  test('returning-member guidance shows while the returning member is on the list, seats are not mentioned without a subscription, and Cancel returns focus to their row', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await openRowAction(h, 'Gone Person', 'Invite again');
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(within(dialog).queryByTestId('invite-seat-notice')).toBeNull();
    await h.user.click(
      within(invitee(dialog, 'gone@acme.test')).getByRole('button', {
        name: 'Remove gone@acme.test',
      }),
    );
    await addInvitee(h, dialog, 'new-person@acme.test');
    expect(dialog).not.toHaveAccessibleDescription();
    await addInvitee(h, dialog, 'GONE@acme.test');
    expect(dialog).toHaveAccessibleDescription(
      "They'll regain workspace access after accepting this invitation.",
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'More actions for Gone Person' }),
      ),
    );
  });

  test('an expired re-invitation keeps one named row and can be resent', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      invitations: [
        {
          kind: 'workspace',
          id: 'inv_returning',
          email: 'GONE@acme.test',
          role: 'member',
          status: 'expired',
          createdAt: '2026-10-02T12:00:00.000Z',
          expiresAt: '2026-10-16T12:00:00.000Z',
          brains: [],
        },
      ],
    });
    await screen.findByRole('table', { name: 'Members' });
    await h.user.fill(screen.getByRole('searchbox', { name: 'Find a member' }), 'Gone Person');
    expect(shownRows()).toHaveLength(1);
    expect(shownRows()[0]).toContain('Expired');
    await openRowAction(h, 'Gone Person', 'Resend invite');
    await vi.waitFor(() => {
      expect(within(memberRow('Gone Person')).getByText('Invited', { exact: true })).toBeTruthy();
      expect(within(memberRow('Gone Person')).queryByText('Expired', { exact: true })).toBeNull();
    });
    expect(shownRows()).toHaveLength(1);
  });

  test('a reader the server does not let invite sees no Invite button and no Invite again action', async () => {
    mountMembers({ ...DIRECTORY, canInviteMembers: false });
    const row = await screen.findByRole('row', { name: /Gone Person/ });
    expect(within(row).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Invite' })).toBeNull();
  });
});

describe('WorkspaceMembersSection: inviting someone', () => {
  test('sends the invite as a member, confirms it and lists the new invite', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();

    await h.user.type(inviteField(dialog), 'jordan');
    expect(within(dialog).getByRole('button', { name: 'Send invites' })).toBeDisabled();
    await h.user.type(inviteField(dialog), '@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    expect(
      await screen.findByRole('dialog', { name: 'Invite sent to jordan@acme.test' }),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Invite' })),
    );
    const sent = h.fake.requests.find(
      (request) => request.operation === 'workspaces.invitations.create',
    );
    expect(sent?.body).toMatchObject({ email: 'jordan@acme.test', role: 'member' });
    await vi.waitFor(() =>
      expect(shownRows()).toContainEqual(
        expect.stringMatching(/jordan@acme\.test.*Invited.*Member/),
      ),
    );
  });

  test('an invite or resend whose email did not send says so and offers its link to copy, instead of saying it was sent, and a resend takes the old link away', async () => {
    const h = mountMembers();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    h.fake.invitationEmail = 'failed';
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.fill(inviteField(dialog), 'sam@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: "Invitation created, but the email didn't send. Copy the link to share it.",
          description: 'sam@acme.test',
        },
      ]),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    const previousLink = screen.getByRole('button', { name: 'Copy link' });

    h.fake.invitationEmail = 'off';
    await openRowAction(h, 'sam@acme.test', 'Resend invite');
    const warning = await screen.findByRole('dialog', {
      name: "Invitation renewed, but the email didn't send. Copy the link to share it.",
    });
    await vi.waitFor(() => expect(previousLink).not.toBeInTheDocument());
    await h.user.click(within(warning).getByRole('button', { name: 'Copy link' }));
    await vi.waitFor(() =>
      expect(written.mock.calls).toEqual([['https://cloud.test/invitations/inv_fake_5']]),
    );
    expect(screen.queryByRole('dialog', { name: 'Invite resent to sam@acme.test' })).toBeNull();
  });

  test('invites or a resend whose email delivery this version does not know say the email was not confirmed and offer each link to copy', async () => {
    const h = mountMembers();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    h.fake.invitationEmail = 'queued';
    await screen.findByRole('table', { name: 'Members' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await addInvitee(h, dialog, 'sam@acme.test');
    await addInvitee(h, dialog, 'rae@acme.test');
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 2 invites' }));
    const unconfirmed =
      "Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.";
    await vi.waitFor(() =>
      expect(
        shownToasts().toSorted((a, b) => (a.description ?? '').localeCompare(b.description ?? '')),
      ).toEqual([
        { type: 'warning', title: unconfirmed, description: 'rae@acme.test' },
        { type: 'warning', title: unconfirmed, description: 'sam@acme.test' },
      ]),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    const copies = screen.getAllByRole('button', { name: 'Copy link' });
    expect(copies).toHaveLength(2);
    await h.user.click(copies[0]);
    await vi.waitFor(() => expect(written).toHaveBeenCalledOnce());
    expect([
      'https://cloud.test/invitations/inv_fake_4',
      'https://cloud.test/invitations/inv_fake_5',
    ]).toContain(written.mock.calls[0]?.[0]);

    await openRowAction(h, 'sam@acme.test', 'Resend invite');
    expect(
      await screen.findByText(
        "Invitation renewed, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Invite resent to sam@acme.test' })).toBeNull();
  });

  test('an invite for someone already a member, or over the daily limit, says so on its row and keeps the dialog filled in', async () => {
    const h = mountMembers(DIRECTORY);
    await screen.findByRole('table', { name: 'Members' });
    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await h.user.fill(inviteField(dialog), 'jordan@acme.test');
    const send = () => h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    h.fake.failNext('workspaces.invitations.create', {
      status: 409,
      data: { reason: 'recipient_is_member', retryable: false },
    });
    await send();
    await expectDialogSays(
      dialog,
      'Not sent: jordan@acme.test is already a member of this workspace.',
    );

    h.fake.failNext('workspaces.invitations.create', {
      status: 409,
      data: {
        reason: 'invitation_limit',
        retryable: true,
        limit: 'workspace',
        maximum: 50,
        retryAt: '2026-11-02T12:00:00.000Z',
      },
    });
    await send();
    const alert = await vi.waitFor(() => {
      const shown = within(dialog).getByRole('alert');
      expect(shown.textContent).toContain('this workspace reached its limit of 50 invitations');
      return shown;
    });
    expect(alert.textContent).toContain('Try again after Nov 2, 2026');
    expect(invitee(dialog, 'jordan@acme.test').contains(alert)).toBe(true);
    expect(screen.queryByRole('dialog', { name: 'Invite sent to jordan@acme.test' })).toBeNull();
    expect(screen.getByRole('table', { name: 'Members', hidden: true }).textContent).not.toContain(
      'jordan@acme.test',
    );
  });
});

function inviteField(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('textbox', { name: 'Add people by email' });
}

function invitee(dialog: HTMLElement, text: string): HTMLElement {
  const row = within(within(dialog).getByRole('list', { name: 'People to invite' }))
    .getAllByRole('listitem')
    .find((item) => item.textContent?.toLowerCase().includes(text.toLowerCase()));
  if (row === undefined) throw new Error(`no invitee row for ${text}`);
  return row;
}

async function addInvitee(
  h: ReturnType<typeof mountMembers>,
  dialog: HTMLElement,
  email: string,
): Promise<void> {
  await h.user.fill(inviteField(dialog), email);
  await h.user.keyboard('{Enter}');
}

function requestsFor(fake: SettingsApiFake, operation: string) {
  return fake.requests.filter((request) => request.operation === operation);
}

async function openRowAction(h: ReturnType<typeof mountMembers>, person: string, item: string) {
  await h.user.click(
    await screen.findByRole('button', {
      name: `More actions for ${person}`,
    }),
  );
  await h.user.click(await screen.findByRole('menuitem', { name: item }));
}

describe('WorkspaceMembersSection: inviting with a role', () => {
  test('a refusal to invite as Admin after losing member management re-reads access, and the invite actions are then gone', async () => {
    const h = mountMembers();
    await screen.findByRole('button', { name: 'More actions for lee@acme.test' });

    await h.user.click(await screen.findByRole('button', { name: 'Invite' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
    await addInvitee(h, dialog, 'jordan@acme.test');
    await h.user.click(
      within(dialog).getByRole('combobox', { name: 'Workspace role for jordan@acme.test' }),
    );
    await h.user.click(await screen.findByRole('option', { name: 'Admin' }));
    h.fake.workspaces = h.fake.workspaces.map((entry) =>
      withWorkspaceGrants(entry, { canManageMembers: false }),
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Send 1 invite' }));

    const reported = await screen.findByText(
      'Not sent: you cannot invite people to this workspace.',
    );
    expect(dialog.contains(reported)).toBe(false);
    expect(requestsFor(h.fake, 'workspaces.invitations.create').map((r) => r.body)).toEqual([
      expect.objectContaining({ email: 'jordan@acme.test', role: 'admin' }),
    ]);
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Invite people to Acme' })).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: 'More actions for lee@acme.test' })).toBeNull(),
    );
  });
});

function acceptInvitation(fake: SettingsApiFake, role: 'admin' | 'member' = 'admin') {
  const invitations = fake.invitations.get(ACME.workspaceId) ?? [];
  fake.invitations.set(
    ACME.workspaceId,
    invitations.map((invite) =>
      invite.id === 'inv_from_owner' ? { ...invite, status: 'accepted' } : invite,
    ),
  );
  fake.members.set(ACME.workspaceId, [
    ...(ACME.members ?? []),
    teamMember('user_lee', 'Lee Park', role),
  ]);
}

const INVITATION_ACCEPTED = {
  eventName: 'invitation_accepted',
  subject: { kind: 'invitation', id: 'inv_from_owner' },
} as const;
const JOINED_BY_DOMAIN = {
  eventName: 'membership_joined',
  subject: { kind: 'member', id: 'user_lee' },
} as const;

function tellThatLeeJoined(
  { fake, notifications }: ReturnType<typeof mountMembers>,
  event: typeof INVITATION_ACCEPTED | typeof JOINED_BY_DOMAIN,
) {
  acceptInvitation(fake, event === JOINED_BY_DOMAIN ? 'member' : 'admin');
  notifications.items = inboxRow({
    ...event,
    actors: [personCredit({ userId: 'user_lee', name: 'Lee Park' })],
    unreadCount: 1,
    workspaceId: ACME.workspaceId,
    brainId: null,
  });
}

function expectJoined(role = 'Admin') {
  const row = screen.getByRole('row', { name: /lee@acme\.test/ });
  expect(within(row).getByRole('button', { name: `${role}, role for Lee Park` })).toBeEnabled();
}

function WebMembersInbox() {
  useNotificationArrivals({
    accountId: SETTINGS_API_ACCOUNT.id,
    workspaceId: ACME.workspaceId,
    openBrain: null,
    onArrival: () => {},
  });
  return <MembersInbox />;
}

function MembersInbox() {
  useNotificationsLive(SETTINGS_API_ACCOUNT.id);
  return (
    <>
      <ShellWorkspaceBell />
      <Outlet />
    </>
  );
}

describe('WorkspaceMembersSection: answered invitations', () => {
  test.each(['Resend invite', 'Cancel invitation'])(
    '%s keeps a person who joined in the list',
    async (action) => {
      const h = mountMembers();
      await screen.findByRole('row', { name: /lee@acme\.test.*Invited/ });
      acceptInvitation(h.fake);
      await openRowAction(h, 'lee@acme.test', action);
      if (action === 'Cancel invitation') {
        const dialog = await screen.findByRole('alertdialog');
        await h.user.click(within(dialog).getByRole('button', { name: action }));
      }
      await vi.waitFor(() => expectJoined());
    },
  );

  test.each(['open', 'closed'])(
    'the notice of an accepted invitation shows the new member when Members was %s',
    async (state) => {
      const { harness: h, router } = mountMembersPage(ACME, MembersInbox);
      await screen.findByRole('row', { name: /lee@acme\.test.*Invited/ });
      await screen.findByRole('button', { name: 'Inbox' });
      if (state === 'closed') await act(() => router.navigate({ href: '/acme' }));
      await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
      tellThatLeeJoined(h, INVITATION_ACCEPTED);
      act(() => emitDocumentsChanged(['notifications']));
      await h.user.click(await screen.findByRole('button', { name: 'Inbox (1 unread)' }));
      const notice = await screen.findByRole('link', { name: /accepted an invitation/ });
      expect(requestsFor(h.fake, 'workspaces.members.list')).toHaveLength(1);
      expect(requestsFor(h.fake, 'workspaces.invitations.list')).toHaveLength(1);
      await h.user.click(notice);
      await vi.waitFor(() => expectJoined());
    },
  );

  test.each([
    ['accepted an invitation', INVITATION_ACCEPTED, 'Admin'],
    ['joined through the company domain', JOINED_BY_DOMAIN, 'Member'],
  ])(
    'Members follows the notice that somebody %s as it arrives on the web',
    async (_, event, role) => {
      const { harness: h } = mountMembersPage(ACME, WebMembersInbox);
      await screen.findByRole('row', { name: /lee@acme\.test.*Invited/ });
      const queryKey = notificationKeys(SETTINGS_API_ACCOUNT.id).arrivals;
      await vi.waitFor(() => expect(h.queries.getQueryState(queryKey)?.status).toBe('success'));
      tellThatLeeJoined(h, event);
      const readAt = h.queries.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
      await vi.waitUntil(() => Date.now() > readAt);
      await h.queries.refetchQueries({ queryKey });
      await vi.waitFor(() => expectJoined(role));
    },
  );
});

describe("WorkspaceMembersSection: a pending invitation's menu", () => {
  test('a pending resend disables only the old invitation’s actions until the row has the new link to copy', async () => {
    const h = mountMembers();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    const actions = await screen.findByRole('button', { name: 'More actions for lee@acme.test' });
    const delivery = h.fake.hold('workspaces.invitations.resend', { phase: 'answer' });
    onTestFinished(() => delivery.release());

    await openRowAction(h, 'lee@acme.test', 'Resend invite');
    await delivery.reached;
    await vi.waitFor(() => expect(actions).toBeDisabled());
    expect(screen.getByRole('button', { name: 'More actions for kai@acme.test' })).toBeEnabled();
    delivery.release();
    await vi.waitFor(() => expect(actions).not.toBeInTheDocument());

    await openRowAction(h, 'lee@acme.test', 'Copy link');
    const link = `${location.origin}/invitations/inv_fake_4`;
    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'success',
        title: 'Link copied',
        description: link,
      }),
    );
    expect(written.mock.calls).toEqual([[link]]);
  });

  test.each(MOTIONS)(
    'a resend removes the previous invitation before the replacement list arrives (motion: %s)',
    async (motion) => {
      await preferMotion(motion);
      const h = mountMembers();
      await screen.findByRole('table', { name: 'Members' });
      const reread = h.fake.hold('workspaces.invitations.list', { phase: 'request' });
      onTestFinished(() => reread.release());

      screen.getByRole('button', { name: 'More actions for lee@acme.test' }).focus();
      await h.user.keyboard('{Enter}');
      await vi.waitFor(() =>
        expect(screen.getByRole('menuitem', { name: 'Copy link' })).toHaveFocus(),
      );
      await h.user.keyboard('{ArrowDown}');
      await vi.waitFor(() =>
        expect(screen.getByRole('menuitem', { name: 'Resend invite' })).toHaveFocus(),
      );
      await h.user.keyboard('{Enter}');

      expect(
        await screen.findByRole('dialog', { name: 'Invite resent to lee@acme.test' }),
      ).toBeTruthy();
      expect(
        requestsFor(h.fake, 'workspaces.invitations.resend').map((r) => r.params.invitationId),
      ).toEqual(['inv_from_owner']);
      await reread.reached;
      expect(shownRows().some((row) => row.includes('lee@acme.test'))).toBe(false);
      await vi.waitFor(() =>
        expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
      );
      reread.release();
      await screen.findByRole('button', { name: 'More actions for lee@acme.test' });
      expect(memberRow('lee@acme.test').textContent).toContain('Invited ');
    },
  );

  test('an unfamiliar resend reply leaves delivery unconfirmed without offering a link or retrying', async () => {
    const h = mountMembers();
    h.fake.replaceEveryAnswer('workspaces.invitations.resend', { kind: 'collection' });
    await screen.findByRole('table', { name: 'Members' });

    await openRowAction(h, 'lee@acme.test', 'Resend invite');

    const warning = await screen.findByRole('dialog', {
      name: "It isn't clear whether the invite to lee@acme.test was resent.",
    });
    expect(within(warning).queryByRole('button', { name: 'Copy link' })).toBeNull();
    expect(requestsFor(h.fake, 'workspaces.invitations.resend')).toHaveLength(1);
  });

  test('a resend over an hourly limit says whose limit and when it can be resent, and one answered with a bare conflict says the invitation may have been answered', async () => {
    const h = mountMembers();
    for (const [limit, maximum, shown] of [
      [
        'inviter_resends',
        100,
        /Not resent: you reached your limit of 100 resends an hour\. Try again after/,
      ],
      [
        'email_resends',
        10,
        /Not resent: this address reached its limit of 10 resends an hour\. Try again after/,
      ],
    ] as const) {
      h.fake.failNext('workspaces.invitations.resend', {
        status: 409,
        data: {
          reason: 'invitation_limit',
          retryable: true,
          limit,
          maximum,
          retryAt: '2026-11-02T15:30:00.000Z',
        },
      });
      await openRowAction(h, 'lee@acme.test', 'Resend invite');
      expect(await screen.findByText(shown)).toBeTruthy();
    }

    h.fake.failNext('workspaces.invitations.resend', { status: 409 });
    await openRowAction(h, 'lee@acme.test', 'Resend invite');
    expect(
      await screen.findByText(
        "Couldn't resend the invitation to lee@acme.test. If it was accepted, declined or canceled, it leaves the list. Otherwise, try again.",
      ),
    ).toBeTruthy();
  });

  test('after a failed resend, closing the menu again puts keyboard focus back on its button', async () => {
    const h = mountMembers();
    h.fake.failNext('workspaces.invitations.resend', { status: 409 });
    await openRowAction(h, 'lee@acme.test', 'Resend invite');
    await screen.findByText(/^Couldn't resend the invitation to lee@acme\.test\./);
    const actions = screen.getByRole('button', { name: 'More actions for lee@acme.test' });
    await vi.waitFor(() => expect(actions).toBeEnabled());

    await h.user.click(actions);
    await screen.findByRole('menuitem', { name: 'Resend invite' });
    await expect.element(page.getByRole('menu')).toHaveFocus();
    await h.user.keyboard('{Escape}');

    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await vi.waitFor(() => expect(actions).toHaveFocus());
  });

  test('an expired invitation offers Resend and Cancel invitation, not Copy link', async () => {
    const h = mountMembers();

    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for old@acme.test' }),
    );

    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Resend invite', 'Cancel invitation']);
  });

  test("the question about canceling an invitation takes focus from the menu; keeping it returns focus to that row's actions button, canceling it moves focus to the search box", async () => {
    const h = mountMembers();
    const actions = await screen.findByRole('button', { name: 'More actions for lee@acme.test' });

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    const question = await screen.findByRole('alertdialog');
    await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
    expect(question.contains(document.activeElement)).toBe(true);
    await h.user.click(within(question).getByRole('button', { name: 'Keep invitation' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(actions));
    expect(requestsFor(h.fake, 'workspaces.invitations.delete')).toEqual([]);

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    await h.user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Cancel invitation',
      }),
    );
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a member' })),
    );
  });
});

interface ConfirmationCase {
  readonly name: string;
  readonly workspace: SettingsApiWorkspaceSeed;
  readonly open: (h: ReturnType<typeof mountMembers>) => Promise<void>;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  readonly pending: string;
  readonly operation: SettingsApiOperation;
  readonly reread: SettingsApiOperation;
  readonly done: string;
  readonly tryAgain: string;
  readonly refusals: readonly (readonly [
    failure: Parameters<SettingsApiFake['failNext']>[1],
    says: string,
  ])[];
  readonly gone: () => boolean;
}

const CONFIRMATIONS: readonly ConfirmationCase[] = [
  {
    name: 'Remove a member',
    workspace: DIRECTORY,
    open: (h) => openRowAction(h, 'Priya Rao', 'Remove from workspace'),
    title: 'Remove Priya Rao from Acme?',
    description:
      "They'll lose access to Acme and its brains. Any brains Priya Rao owns alone will move to you. Any brain they're still setting up is canceled.",
    action: 'Remove',
    pending: 'Removing',
    operation: 'workspaces.members.remove',
    reread: 'workspaces.members.list',
    done: 'Priya Rao removed',
    tryAgain: "Couldn't remove Priya Rao. Try again.",
    refusals: [
      [
        { answer: 'none', applied: false },
        "It isn't clear whether Priya Rao was removed. Reload the page to check.",
      ],
      [{ status: 403 }, "You can't remove Priya Rao."],
      [
        {
          status: 409,
          data: { reason: 'brain_access_blocked', brainId: 'brain-1', retryable: false },
        },
        "Couldn't remove Priya Rao: access to one of their brains can't change until we fix a problem with it.",
      ],
      [
        { status: 409, code: 'ADMINISTRATOR_REQUIRED' },
        "Couldn't remove Priya Rao. Contact support@openknowledge.com.",
      ],
      [
        { status: 404, message: 'Workspace not found', data: { resource: 'workspace' } },
        'This workspace is no longer available.',
      ],
    ],
    gone: () => within(memberRow('Priya Rao')).queryByText('Deactivated') !== null,
  },
  {
    name: 'Cancel an invitation',
    workspace: ACME,
    open: (h) => openRowAction(h, 'lee@acme.test', 'Cancel invitation'),
    title: 'Cancel the invitation for lee@acme.test?',
    description: 'The invitation link stops working.',
    action: 'Cancel invitation',
    pending: 'Canceling',
    operation: 'workspaces.invitations.delete',
    reread: 'workspaces.invitations.list',
    done: 'Invitation for lee@acme.test canceled',
    tryAgain: "Couldn't cancel the invitation for lee@acme.test. Try again.",
    refusals: [
      [
        { answer: 'none', applied: false },
        "It isn't clear whether the invitation for lee@acme.test was canceled. Reload the page to check.",
      ],
      [{ status: 403 }, "You can't manage invites in this workspace."],
    ],
    gone: () => screen.queryByText('lee@acme.test', { selector: 'td span' }) === null,
  },
];

describe('WorkspaceMembersSection: confirmations', () => {
  test.each(CONFIRMATIONS)(
    '$name asks first, stays open and busy while it is answered, says inside why it was not done, and changes the list before it is read again',
    async (row) => {
      const h = mountMembers(row.workspace);
      const sent = () => requestsFor(h.fake, row.operation).length;

      await row.open(h);
      const dialog = await screen.findByRole('alertdialog', { name: row.title });
      expect(dialog.textContent).toContain(row.description);
      expect(sent()).toBe(0);
      const confirm = () => h.user.click(within(dialog).getByRole('button', { name: row.action }));

      h.fake.failNext(row.operation, { status: 503 });
      const waiting = h.fake.hold(row.operation);
      await confirm();
      await waiting.reached;
      const busyButton = within(dialog).getByRole('button', { name: row.pending });
      expect(busyButton.getAttribute('aria-busy')).toBe('true');
      await h.user.keyboard('{Escape}');
      expect(screen.getByRole('alertdialog', { name: row.title })).toBe(dialog);
      waiting.release();
      await expectDialogSays(dialog, row.tryAgain);

      for (const [failure, says] of row.refusals) {
        h.fake.failNext(row.operation, failure);
        await confirm();
        await expectDialogSays(dialog, says);
        expect(screen.getByRole('alertdialog', { name: row.title })).toBe(dialog);
      }
      expect(row.gone()).toBe(false);

      const reread = h.fake.hold(row.reread, { phase: 'request' });
      onTestFinished(() => reread.release());
      await confirm();
      await reread.reached;
      expect(await screen.findByRole('dialog', { name: row.done })).toBeTruthy();
      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(row.gone()).toBe(true);
      expect(sent()).toBe(row.refusals.length + 2);
      expect(h.fake.violations).toEqual([]);
    },
  );

  test('a confirmation outlives its row: a refusal whose refresh deactivates the person still shows in the open dialog', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const members = h.fake.members.get(DIRECTORY.workspaceId) ?? [];
    const priya = members.findIndex((member) => member.userId === 'user_priya');
    members.splice(priya, 1, {
      ...members[priya],
      status: 'removed',
      removedAt: '2026-11-02T00:00:00.000Z',
    } as (typeof members)[number]);
    h.fake.failNext('workspaces.members.remove', {
      status: 409,
      data: { reason: 'busy', retryable: true },
    });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    await vi.waitFor(() =>
      expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull(),
    );
    expect(within(memberRow('Priya Rao')).queryByRole('button')).toBeNull();
    expect(screen.getByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' })).toBe(dialog);
    expect(within(dialog).getByRole('alert').textContent).toBe(
      "Couldn't remove Priya Rao. Try again.",
    );
  });

  test('a removal whose answer is lost after it applied says only that the person was removed, even when they owned brains alone', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE]));

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    h.fake.failNext('workspaces.members.remove', { answer: 'none', applied: true });

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await screen.findByRole('dialog', { name: 'Priya Rao removed' })).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).not.toBeNull(),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
    );
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toHaveLength(1);
    expect(h.fake.violations).toEqual([]);
  });

  test('someone deactivated who still holds a seat can be removed, and only then invited again', async () => {
    const h = mountMembers({
      ...DIRECTORY,
      members: DIRECTORY.members?.map((member) =>
        member.userId === 'user_gone' ? { ...member, holdsSeat: true } : member,
      ),
    });
    const actions = async () => {
      await h.user.click(
        await screen.findByRole('button', { name: 'More actions for Gone Person' }),
      );
      const menu = await screen.findByRole('menu');
      return within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent);
    };

    expect(await actions()).toEqual(['Remove from workspace']);
    await h.user.click(screen.getByRole('menuitem', { name: 'Remove from workspace' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Remove Gone Person from Acme?',
    });
    const reread = h.fake.hold('workspaces.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(await screen.findByRole('dialog', { name: 'Gone Person removed' })).toBeTruthy();
    await reread.reached;
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await actions()).toEqual(['Invite again']);
    expect(within(memberRow('Gone Person')).getByText('Deactivated')).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test('removing someone the workspace has no record of says they are no longer in it and drops their row', async () => {
    const h = mountMembers(DIRECTORY);

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    const members = h.fake.members.get(DIRECTORY.workspaceId) ?? [];
    members.splice(
      members.findIndex((member) => member.userId === 'user_priya'),
      1,
    );

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(
      await screen.findByRole('dialog', {
        name: 'Priya Rao is no longer in this workspace.',
      }),
    ).toBeTruthy();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(screen.queryByText('Priya Rao', { selector: 'span' })).toBeNull(),
    );
    await vi.waitFor(() =>
      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
    );
    expect(
      screen.queryByText(
        (_, element) => element?.textContent === "Couldn't remove Priya Rao. Try again.",
      ),
    ).toBeNull();
    expect(h.fake.violations).toEqual([]);
  });

  test('a cancel refused because the invitation was already accepted closes the confirmation, says so once, and the row leaves', async () => {
    const h = mountMembers();

    await openRowAction(h, 'lee@acme.test', 'Cancel invitation');
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Cancel the invitation for lee@acme.test?',
    });
    const invitations = h.fake.invitations.get(ACME.workspaceId) ?? [];
    const lee = invitations.findIndex((invitation) => invitation.id === 'inv_from_owner');
    invitations.splice(lee, 1, {
      ...invitations[lee],
      status: 'accepted',
    } as (typeof invitations)[number]);

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel invitation' }));

    expect(
      await screen.findAllByRole('dialog', {
        name: 'lee@acme.test already accepted or declined the invitation.',
      }),
    ).toHaveLength(1);
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(screen.queryByRole('row', { name: /lee@acme\.test/ })).toBeNull(),
    );
  });
});

function plantedRow(assignableRoles: ('owner' | 'admin' | 'member')[], canRemove: boolean) {
  const changeRoleReasons = assignableRoles.length > 0 ? [] : ['insufficient_role'];
  const removeReasons = canRemove ? [] : ['insufficient_role'];
  return {
    capabilities: {
      changeRole: {
        allowed: changeRoleReasons.length === 0,
        reasons: changeRoleReasons,
        assignableRoles,
      },
      remove: { allowed: removeReasons.length === 0, reasons: removeReasons },
    },
  };
}

type RowDecisions = NonNullable<
  NonNullable<SettingsApiWorkspaceSeed['members']>[number]['decisions']
>;

function teamMember(
  userId: string,
  name: string,
  role: 'owner' | 'admin' | 'member',
  decisions?: RowDecisions,
) {
  return {
    userId,
    name,
    email: `${userId.replace('user_', '')}@acme.test`,
    role,
    status: 'active' as const,
    removedAt: null,
    ...(decisions === undefined ? {} : { decisions }),
  };
}

const ROLES: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  members: [
    teamMember(SETTINGS_API_ACCOUNT.id, SETTINGS_API_ACCOUNT.name, 'owner'),
    teamMember('user_olu', 'Olu Bello', 'owner'),
    teamMember('user_maya', 'Maya Chen', 'admin', plantedRow(['member'], false)),
    teamMember('user_priya', 'Priya Rao', 'member', plantedRow([], true)),
    teamMember('user_kim', 'Kim Park', 'member', plantedRow([], false)),
    teamMember('user_noor', 'Noor Diaz', 'member'),
  ],
};

function memberRow(name: string): HTMLElement {
  const cell = screen.getByText(name, { selector: 'span' });
  const row = cell.closest('tr');
  if (row === null) throw new Error(`${name} has no row`);
  return row;
}

function savedCheckShown(name: string): boolean {
  return memberRow(name).querySelector('[data-slot="settings-saved-check"][data-shown]') !== null;
}

async function expectSavedRole(name: string, role: string) {
  await vi.waitFor(() => {
    expect(savedCheckShown(name)).toBe(true);
    expect(within(memberRow(name)).getByText(role)).toBeTruthy();
  });
}

async function openRoleMenu(h: ReturnType<typeof mountMembers>, name: string) {
  await h.user.click(
    await screen.findByRole('button', { name: (label) => label.endsWith(`, role for ${name}`) }),
  );
  return screen.findByRole('menu');
}

function roleUpdates(fake: SettingsApiFake): unknown[] {
  return requestsFor(fake, 'workspaces.members.update').map((request) => request.body);
}

const MANAGED_OWNER = teamMember(SETTINGS_API_ACCOUNT.id, SETTINGS_API_ACCOUNT.name, 'owner');
const CHANGING_MEMBER = teamMember('user_priya', 'Priya Rao', 'member');
const UNCHANGED_MEMBER = teamMember('user_noor', 'Noor Diaz', 'member');
const MANAGED_PENDING_ROSTER: SettingsApiWorkspaceSeed = {
  ...ACME,
  invitations: [],
  members: [MANAGED_OWNER, CHANGING_MEMBER, UNCHANGED_MEMBER],
  membersChangeUnsettled: true,
};
const PENDING_MEMBER_EXPLANATION = /permission change is still being applied/i;
const PENDING_MEMBER_COPY = 'A permission change is still being applied. Try again in a moment.';

function enabledMemberActions(name: string): HTMLElement[] {
  return within(memberRow(name))
    .queryAllByRole('button', {
      name: (label) => label.endsWith(`, role for ${name}`) || label === `More actions for ${name}`,
    })
    .filter((button) => !button.matches(':disabled, [aria-disabled="true"]'));
}

function expectMemberActions(name: string, role: string) {
  const actions = enabledMemberActions(name);
  expect(actions).toHaveLength(2);
  const row = within(memberRow(name));
  expect(row.getByRole('button', { name: `${role}, role for ${name}` })).toBeVisible();
  expect(row.getByRole('button', { name: `More actions for ${name}` })).toBeVisible();
}

function expectOnlyOwnerSelfMenu() {
  const { name } = MANAGED_OWNER;
  const row = within(memberRow(name));
  const menu = row.getByRole('button', { name: `More actions for ${name}` });
  expect(row.getByText('Owner', { exact: true })).toBeVisible();
  expect(menu).toBeVisible();
  expect(enabledMemberActions(name)).toEqual([menu]);
}

async function expectReadablePendingRoster() {
  return vi.waitFor(() => {
    const section = within(screen.getByRole('region', { name: 'People in this workspace' }));
    expect(section.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(shownRows()).toHaveLength(3);
    expectOnlyOwnerSelfMenu();
    for (const { name } of [CHANGING_MEMBER, UNCHANGED_MEMBER]) {
      expect(within(memberRow(name)).getByText('Member', { exact: true })).toBeVisible();
      expect(enabledMemberActions(name), name).toEqual([]);
    }
    return section;
  });
}

describe('WorkspaceMembersSection: temporary member actions', () => {
  test('a roster already on screen announces a permission change that a refresh finds pending from a status region that stayed empty for a frame first', async () => {
    const settled = [MANAGED_OWNER, CHANGING_MEMBER, UNCHANGED_MEMBER];
    const h = mountMembers({ ...ACME, invitations: [], members: settled });
    const roster = within(await screen.findByRole('region', { name: 'People in this workspace' }));
    await vi.waitFor(() => {
      expect(roster.getByRole('table', { name: 'Members' })).toBeVisible();
      expect(shownRows()).toHaveLength(3);
    });
    expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
    const events = recordLiveRegions();
    h.fake.setMembersChangeUnsettled(ACME.workspaceId, true);

    await h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).workspaceRoster(ACME.workspaceId),
    });

    const notice = await vi.waitFor(() => {
      const [shown, ...others] = roster
        .getAllByRole('status')
        .filter((status) => status.textContent === PENDING_MEMBER_COPY);
      expect(others).toEqual([]);
      if (shown === undefined) throw new Error('no status region holds the pending copy');
      return shown;
    });
    expect(roster.getByRole('table', { name: 'Members' })).toBeVisible();
    expect(arrivalOf(events(), notice, PENDING_MEMBER_COPY)).toBe(AFTER_EMPTY_FRAME);
  });

  test('a roster with a permission change still being applied explains why nobody can be changed, and restores the controls once it settles', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = mountMembers(MANAGED_PENDING_ROSTER);
    const roster = await expectReadablePendingRoster();
    await vi.waitFor(() => expect(roster.getByText(PENDING_MEMBER_EXPLANATION)).toBeVisible());
    h.fake.setMembersChangeUnsettled(ACME.workspaceId, false);
    h.fake.members.set(ACME.workspaceId, [
      MANAGED_OWNER,
      { ...CHANGING_MEMBER, role: 'admin' },
      UNCHANGED_MEMBER,
    ]);

    await vi.waitFor(async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(
        screen.getByRole('button', { name: `Admin, role for ${CHANGING_MEMBER.name}` }),
      ).toBeVisible();
    });
    expect(shownRows()).toHaveLength(3);
    expectMemberActions(CHANGING_MEMBER.name, 'Admin');
    expectMemberActions(UNCHANGED_MEMBER.name, 'Member');
    expectOnlyOwnerSelfMenu();
    expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
  });

  test('a former member who rejoins while their return is applied shows as a member once it settles', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const departed = {
      ...CHANGING_MEMBER,
      status: 'removed' as const,
      removedAt: '2026-11-02T00:00:00.000Z',
    };
    const h = mountMembers({
      ...MANAGED_PENDING_ROSTER,
      members: [MANAGED_OWNER, departed, UNCHANGED_MEMBER],
    });
    await vi.waitFor(() =>
      expect(within(memberRow(CHANGING_MEMBER.name)).queryByText('Deactivated')).not.toBeNull(),
    );
    h.fake.members.set(ACME.workspaceId, [MANAGED_OWNER, CHANGING_MEMBER, UNCHANGED_MEMBER]);
    h.fake.setMembersChangeUnsettled(ACME.workspaceId, false);

    await vi.waitFor(async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(
        screen.getByRole('button', { name: `Member, role for ${CHANGING_MEMBER.name}` }),
      ).toBeVisible();
    });
    expect(within(memberRow(CHANGING_MEMBER.name)).queryByText('Deactivated')).toBeNull();
    expect(shownRows()).toHaveLength(3);
  });

  test('an Admin sees Company access, and an Owner row they cannot change without a temporary explanation', async () => {
    mountMembers({
      ...ACME,
      role: 'admin',
      invitations: [],
      members: [
        teamMember(SETTINGS_API_ACCOUNT.id, SETTINGS_API_ACCOUNT.name, 'admin'),
        teamMember('user_olu', 'Olu Bello', 'owner'),
        UNCHANGED_MEMBER,
      ],
    });

    expect(await screen.findByRole('table', { name: 'Members' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Company access' })).toBeVisible();
    expect(within(memberRow('Olu Bello')).getByText('Owner', { exact: true })).toBeVisible();
    expect(enabledMemberActions('Olu Bello')).toEqual([]);
    expectMemberActions(UNCHANGED_MEMBER.name, 'Member');
    expect(screen.queryByText(PENDING_MEMBER_EXPLANATION)).toBeNull();
  });
});

const WINE = { brainId: 'brain_wine', name: 'Wine' };
const LAUNCH = { brainId: 'brain_launch', name: 'Launch plan' };

function withPriyaOwningAlone(
  workspace: SettingsApiWorkspaceSeed,
  brains: readonly { brainId: string; name: string }[],
): SettingsApiWorkspaceSeed {
  return {
    ...workspace,
    members: (workspace.members ?? []).map((person) =>
      person.userId === 'user_priya' ? { ...person, ownsAlone: brains } : person,
    ),
  };
}

const MOVES_TO_YOU = 'Any brains Priya Rao owns alone will move to you.';
const UNFINISHED_ARE_CANCELED = "Any brain they're still setting up is canceled.";

describe('WorkspaceMembersSection: removing the only Owner of brains', () => {
  test('a workspace Owner is warned in general terms, removes the person without naming a brain and is told which brains they now own', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE, LAUNCH]));

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription(
      `They'll lose access to Acme and its brains. ${MOVES_TO_YOU} ${UNFINISHED_ARE_CANCELED}`,
    );
    expect(within(dialog).queryByRole('list')).toBeNull();
    expect(within(dialog).queryByText('Wine')).toBeNull();

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    expect(
      await screen.findByRole('dialog', {
        name: "Priya Rao removed. You're now an Owner of Launch plan and Wine.",
      }),
    ).toBeTruthy();
    expect(requestsFor(h.fake, 'workspaces.members.remove').map((request) => request.body)).toEqual(
      [undefined],
    );
  });

  test('an Admin cannot remove the only Owner of brains, is told how many, and is promised no brains, also when they were still an Owner when they asked', async () => {
    const h = mountMembers(withPriyaOwningAlone(DIRECTORY, [WINE, LAUNCH]));
    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    expect(dialog).toHaveAccessibleDescription(expect.stringContaining(MOVES_TO_YOU));
    h.fake.workspaces = h.fake.workspaces.map((workspace) =>
      workspace.id === DIRECTORY.workspaceId ? { ...workspace, role: 'admin' } : workspace,
    );

    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));

    const refused = await screen.findByRole('alertdialog', { name: "You can't remove Priya Rao" });
    expect(refused).toHaveAccessibleDescription(
      "They're the only Owner of 2 brains. Ask a workspace Owner to remove Priya Rao.",
    );
    expect(within(refused).queryByText('Wine')).toBeNull();
    expect(
      within(refused)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Got it']);
    await vi.waitFor(() => expect(refused.contains(document.activeElement)).toBe(true));
    expect(within(memberRow('Priya Rao')).queryByText('Deactivated')).toBeNull();
    await h.user.click(within(refused).getByRole('button', { name: 'Got it' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toHaveLength(1);
    await vi.waitFor(() =>
      expect(requestsFor(h.fake, 'workspaces.list').length).toBeGreaterThan(1),
    );

    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const reopened = await screen.findByRole('alertdialog', {
      name: 'Remove Priya Rao from Acme?',
    });
    await vi.waitFor(() =>
      expect(reopened).toHaveAccessibleDescription(
        `They'll lose access to Acme and its brains. ${UNFINISHED_ARE_CANCELED}`,
      ),
    );
  });
});

describe('WorkspaceMembersSection: role menus', () => {
  test('each row offers exactly the roles the server lists for it, and no menu when it lists nothing', async () => {
    const h = mountMembers(ROLES);

    const maya = await openRoleMenu(h, 'Maya Chen');
    const mayaRoles = within(maya).getAllByRole('menuitemradio');
    expect(mayaRoles.map((item) => [item.textContent, item.getAttribute('aria-checked')])).toEqual([
      ['Admin', 'true'],
      ['Member', 'false'],
    ]);
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.queryByRole('button', { name: 'More actions for Maya Chen' })).toBeNull();

    expect(
      within(memberRow('Priya Rao')).queryByRole('button', { name: /, role for / }),
    ).toBeNull();
    const actions = screen.getByRole('button', { name: 'More actions for Priya Rao' });
    await openRowAction(h, 'Priya Rao', 'Remove from workspace');
    const confirmation = await screen.findByRole('alertdialog');
    await h.user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(document.activeElement).toBe(actions));
    expect(requestsFor(h.fake, 'workspaces.members.remove')).toEqual([]);

    expect(screen.getByText('kim@acme.test')).toBeTruthy();
    expect(within(memberRow('Kim Park')).queryByRole('button')).toBeNull();
  });

  test('any other role change is sent at once, keeps its menu busy until it is saved, then shows the check beside the role and one toast naming the change', async () => {
    const h = mountMembers(ROLES);
    const saving = h.fake.hold('workspaces.members.update');
    onTestFinished(saving.release);

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await saving.reached;
    const menu = screen.getByRole('button', {
      name: (label) => label.endsWith(', role for Noor Diaz'),
    });
    expect(menu.getAttribute('aria-busy')).toBe('true');
    saving.release();

    await expectSavedRole('Noor Diaz', 'Admin');
    expect(menu.getAttribute('aria-busy')).toBeNull();
    expect(roleUpdates(h.fake)).toEqual([{ role: 'admin' }]);
    expect(await screen.findByRole('heading', { name: 'Noor Diaz is now an Admin' })).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test('making someone an Owner asks first, sends nothing on Cancel and returns focus to their role, then saves on confirming with the check and a toast', async () => {
    const h = mountMembers(ROLES);
    const ask = async () => {
      await openRoleMenu(h, 'Noor Diaz');
      await h.user.click(screen.getByRole('menuitemradio', { name: 'Owner' }));
      return screen.findByRole('alertdialog', { name: 'Make Noor Diaz an Owner?' });
    };

    const cancelled = await ask();
    expect(cancelled).toHaveAccessibleDescription(
      'As an Owner, Noor Diaz can manage billing, delete Acme, and change or remove any Owner, including you.',
    );
    await h.user.click(within(cancelled).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Member, role for Noor Diaz' })).toHaveFocus(),
    );
    expect(roleUpdates(h.fake)).toEqual([]);

    await h.user.click(within(await ask()).getByRole('button', { name: 'Make Owner' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('dialog', { name: 'Noor Diaz is now an Owner' })).toBeTruthy();
    expect(roleUpdates(h.fake)).toEqual([{ role: 'owner' }]);
    await expectSavedRole('Noor Diaz', 'Owner');
    expect(h.fake.violations).toEqual([]);
  });

  test('a role change refused because the person was removed meanwhile shows Not saved under the role, names them, and reads the roster again', async () => {
    const h = mountMembers(ROLES);
    await screen.findByText('noor@acme.test');
    const rosterReads = () => requestsFor(h.fake, 'workspaces.members.list').length;
    const before = rosterReads();
    h.fake.failNext('workspaces.members.update', {
      status: 409,
      data: { reason: 'member_removed', retryable: false, reasons: ['member_removed'] },
    });

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'error',
        title: 'Not saved',
        description: 'Noor Diaz is no longer in this workspace.',
      }),
    );
    expect(roleUpdates(h.fake)).toEqual([{ role: 'admin' }]);
    await vi.waitFor(() =>
      expect(within(memberRow('Noor Diaz')).getByText('Not saved')).toBeTruthy(),
    );
    await vi.waitFor(() => expect(rosterReads()).toBeGreaterThan(before));
    expect(within(memberRow('Noor Diaz')).getByText('Member')).toBeTruthy();
    expect(savedCheckShown('Noor Diaz')).toBe(false);
  });

  test('a role change that only support can make says so', async () => {
    const h = mountMembers(ROLES);
    await screen.findByText('noor@acme.test');
    h.fake.failNext('workspaces.members.update', { status: 409, code: 'ADMINISTRATOR_REQUIRED' });

    await openRoleMenu(h, 'Noor Diaz');
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'error',
        title: 'Not saved',
        description: "Couldn't change Noor Diaz's role. Contact support@openknowledge.com.",
      }),
    );
  });

  test('a change refused because the workspace would have no Owner says so, not only Not saved', async () => {
    const h = mountMembers({
      ...ROLES,
      members: [
        teamMember(
          SETTINGS_API_ACCOUNT.id,
          SETTINGS_API_ACCOUNT.name,
          'owner',
          plantedRow(['admin', 'member'], false),
        ),
        teamMember('user_noor', 'Noor Diaz', 'member'),
      ],
    });

    await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Admin' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Admin?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual({
        type: 'error',
        title: 'Not saved',
        description: 'Make someone else an Owner first.',
      }),
    );
    expect(roleUpdates(h.fake)).toEqual([{ role: 'admin' }]);
    expect(within(memberRow(SETTINGS_API_ACCOUNT.name)).getByText('Not saved')).toBeTruthy();
  });

  test('explains the ownership limit when a member cannot become an Owner', async () => {
    const h = mountMembers(ROLES);
    h.fake.failNext('workspaces.members.update', { status: 409, code: 'OWNED_WORKSPACE_LIMIT' });
    await openRoleMenu(h, 'Noor Diaz');
    await page.getByRole('menuitemradio', { name: 'Owner' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Make Noor Diaz an Owner?' });
    await dialog.getByRole('button', { name: 'Make Owner' }).click();

    await expect.element(page.getByRole('heading', { name: 'Not saved' })).toBeVisible();
    expect(shownToasts()).toContainEqual({
      type: 'error',
      title: 'Not saved',
      description: 'Noor Diaz already owns the maximum number of workspaces.',
    });
    await expect
      .element(page.getByRole('button', { name: 'Member, role for Noor Diaz' }))
      .toBeVisible();
    expect(h.fake.violations).toEqual([]);
  });

  test('someone holding admin,owner shows as Owner with no role checked, and can be set to just Owner without a question', async () => {
    const h = mountMembers({
      ...ROLES,
      members: [
        teamMember(SETTINGS_API_ACCOUNT.id, SETTINGS_API_ACCOUNT.name, 'owner'),
        teamMember('user_olu', 'Olu Bello', 'owner'),
        { ...teamMember('user_lee', 'Lee Wong', 'member'), role: 'admin,owner' },
      ],
    });

    expect(await screen.findByRole('button', { name: 'Owner, role for Lee Wong' })).toBeVisible();
    const menu = await openRoleMenu(h, 'Lee Wong');
    expect(
      within(menu)
        .getAllByRole('menuitemradio')
        .filter((item) => item.getAttribute('aria-checked') === 'true'),
    ).toEqual([]);
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Owner' }));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    await vi.waitFor(() => expect(roleUpdates(h.fake)).toEqual([{ role: 'owner' }]));
    await expectSavedRole('Lee Wong', 'Owner');
    expect(h.fake.members.get(ROLES.workspaceId)?.find((m) => m.userId === 'user_lee')?.role).toBe(
      'owner',
    );
    expect(h.fake.violations).toEqual([]);
  });

  test.each([
    {
      name: 'Change your own role',
      person: SETTINGS_API_ACCOUNT.name,
      choose: 'Admin',
      title: 'Change your role to Admin?',
      description: 'Only an Owner can make you an Owner again.',
      action: 'Change role',
      sent: { role: 'admin' },
      done: "You're now an Admin",
    },
    {
      name: "Take away another person's Owner role",
      person: 'Olu Bello',
      choose: 'Admin',
      title: 'Make Olu Bello an Admin?',
      description:
        'Olu Bello will no longer be an Owner. Only an Owner can make them an Owner again.',
      action: 'Make Admin',
      sent: { role: 'admin' },
      done: 'Olu Bello is now an Admin',
    },
    {
      name: 'Make another Owner a Member',
      person: 'Olu Bello',
      choose: 'Member',
      title: 'Make Olu Bello a Member?',
      description:
        "Olu Bello will no longer be an Owner or manage members and workspace settings. Invitations they sent that a member couldn't send are canceled. Only an Owner can make them an Owner again.",
      action: 'Make Member',
      sent: { role: 'member' },
      done: 'Olu Bello is now a Member',
    },
    {
      name: 'Make an Admin a Member',
      person: 'Maya Chen',
      choose: 'Member',
      title: 'Make Maya Chen a Member?',
      description:
        "Maya Chen will stop managing members and workspace settings. Invitations they sent that a member couldn't send are canceled.",
      action: 'Make Member',
      sent: { role: 'member' },
      done: 'Maya Chen is now a Member',
    },
  ])('$name asks first and sends nothing until confirmed', async (row) => {
    const h = mountMembers(ROLES);

    await openRoleMenu(h, row.person);
    await h.user.click(screen.getByRole('menuitemradio', { name: row.choose }));
    const dialog = await screen.findByRole('alertdialog', { name: row.title });
    expect(dialog).toHaveAccessibleDescription(row.description);
    expect(roleUpdates(h.fake)).toEqual([]);
    await h.user.click(within(dialog).getByRole('button', { name: row.action }));

    await vi.waitFor(() => expect(roleUpdates(h.fake)).toEqual([row.sent]));
    await expectSavedRole(row.person, row.choose);
    expect(await screen.findByRole('dialog', { name: row.done })).toBeTruthy();
    expect(h.fake.violations).toEqual([]);
  });

  test('making yourself a Member keeps you on Members, now as a list you can only read', async () => {
    const { harness: h, router } = mountMembersPage(ROLES);
    const directory = await h.queries.fetchQuery(
      workspaceActiveMembersReadOptions(async () => h.host, {
        accountId: SETTINGS_API_ACCOUNT.id,
        workspaceId: ROLES.workspaceId,
      }),
    );
    expect(directory.items.find(({ user }) => user.id === SETTINGS_API_ACCOUNT.id)?.role).toBe(
      'owner',
    );

    await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(screen.getByRole('menuitemradio', { name: 'Member' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Member?' });
    expect(
      within(dialog).getByText(
        "Only an Owner can make you an Owner again. You'll also stop managing members and workspace settings. Invitations you sent that a member couldn't send are canceled.",
      ),
    ).toBeTruthy();
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));

    await vi.waitFor(() => {
      expect(screen.queryByRole('button', { name: /, role for / })).toBeNull();
      expect(within(memberRow(SETTINGS_API_ACCOUNT.name)).getByText('Member')).toBeTruthy();
    });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
    expect(roleUpdates(h.fake)).toEqual([{ role: 'member' }]);
  });
});
