import { useQuery } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { WorkspaceSettingsPage } from '@/cloud-web/SettingsPages';
import { shellQueries } from '@/cloud-web/shell-data';
import { shellWorkspaces } from '@/cloud-web/shell-lists';
import { WorkspaceSwitcher } from '@/cloud-web/WorkspaceSwitcher';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { rememberLastWorkspace } from '@/lib/last-open-brain';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { expectDialogSays } from '../kit/dialog-answer.test-helper';
import { WorkspaceGeneralSection } from './WorkspaceGeneralSection';

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
};
const GLOBEX: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_globex',
  name: 'Globex',
  alias: 'globex',
  role: 'member',
};
const INITECH: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_initech',
  name: 'Initech',
  alias: 'initech',
  role: 'member',
};
const DOCS: SettingsApiBrainSeed = {
  brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  workspaceId: ACME.workspaceId,
  name: 'Docs',
  alias: 'docs',
  role: 'owner',
};
const { brainId: docsBrainId, ...docsFields } = DOCS;
const DOCS_BRAIN = { ...docsFields, id: docsBrainId, brainId: docsBrainId };
const SCOPE = {
  layer: 'workspace',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: ACME.workspaceId,
} as const;

function mountGeneral({
  role = 'owner',
  brains = [],
  workspaces = [ACME, GLOBEX],
}: {
  role?: 'owner' | 'admin' | 'member';
  brains?: readonly SettingsApiBrainSeed[];
  workspaces?: readonly SettingsApiWorkspaceSeed[];
} = {}) {
  return mountSettingsSection(
    ({ host }) => (
      <WorkspaceGeneralSection
        host={host}
        scope={SCOPE}
        location="Acme"
        open={() => undefined}
        deleted={() => undefined}
        unavailable={() => null}
      />
    ),
    {
      workspaces: workspaces.map((entry) =>
        entry.workspaceId === ACME.workspaceId ? { ...entry, role } : entry,
      ),
      brains,
    },
  );
}

function WorkspaceNames() {
  const list = useQuery(shellQueries(SETTINGS_API_ACCOUNT.id).workspaces());
  return (
    <ShellSidebarProvider>
      <WorkspaceSwitcher
        accountId={SETTINGS_API_ACCOUNT.id}
        query={list}
        workspaces={list.data === undefined ? null : shellWorkspaces(list.data)}
        joining={[]}
        guests={[]}
        currentGuest={null}
        current={null}
        othersUnread={false}
        workspaceSettings={null}
      />
    </ShellSidebarProvider>
  );
}

function mountRoute(workspaces: readonly SettingsApiWorkspaceSeed[]) {
  const root = createRootRoute({
    component: () => (
      <>
        <WorkspaceNames />
        <Outlet />
      </>
    ),
  });
  const general = createRoute({
    getParentRoute: () => root,
    path: '/acme/~/settings/general',
    component: () => <WorkspaceSettingsPage alias="acme" sectionId="general" />,
  });
  const home = createRoute({
    getParentRoute: () => root,
    path: '/$workspace',
    component: () => <p>Workspace home</p>,
  });
  const setup = createRoute({
    getParentRoute: () => root,
    path: '/setup',
    component: () => <p>Set up workspace</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([general, home, setup]),
    history: createMemoryHistory({ initialEntries: ['/acme/~/settings/general'] }),
  });
  const h = mountSettingsSection(() => <RouterProvider router={router} />, {
    workspaces,
    brains: [DOCS],
  });
  return { ...h, router };
}

async function openDialog(h: ReturnType<typeof mountGeneral>) {
  const trigger = await screen.findByRole('button', { name: 'Delete workspace' });
  await vi.waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  await h.user.click(trigger);
  return screen.findByRole('alertdialog', { name: 'Delete Acme?' });
}

async function confirm(h: ReturnType<typeof mountGeneral>, dialog: HTMLElement) {
  await h.user.fill(within(dialog).getByRole('textbox', { name: 'Type Acme to confirm.' }), 'Acme');
  await h.user.keyboard('{Enter}');
}

function deletions(h: ReturnType<typeof mountGeneral>) {
  return h.fake.requests.filter((request) => request.operation === 'workspaces.delete');
}

describe('Workspace deletion', () => {
  test.for(['owner', 'admin', 'member'] as const)(
    'only owners see Danger zone (%s)',
    async (role) => {
      mountGeneral({ role });
      await screen.findByText('Teams Pro');
      expect(screen.queryByText('Danger zone') !== null).toBe(role === 'owner');
    },
  );

  test('a denied server decision hides deletion even when the caller is an owner', async () => {
    mountGeneral({ workspaces: [{ ...ACME, canDelete: false }] });
    await screen.findByText('Teams Pro');
    expect(screen.queryByText('Danger zone')).toBeNull();
  });

  test('a failed brain-list read does not prevent deletion or leave known brain caches behind', async () => {
    const h = mountGeneral();
    h.fake.failNext('brains.list', { status: 403 });
    const keys = settingsKeys(SETTINGS_API_ACCOUNT.id);
    h.queries.setQueryData(keys.brain(DOCS.brainId), DOCS_BRAIN);
    const dialog = await openDialog(h);
    await confirm(h, dialog);
    expect(await screen.findByText(exactTextContent('Acme deleted'))).toBeTruthy();
    expect(h.queries.getQueryData(keys.brain(DOCS.brainId))).toBeUndefined();
  });

  test('the dialog warns that a subscribed workspace loses its subscription with no refund', async () => {
    const h = mountGeneral({
      workspaces: [{ ...ACME, billing: { status: 'active', cancelAt: null } }, GLOBEX],
    });
    const dialog = await openDialog(h);
    expect(dialog.textContent).toContain(
      "Nobody can open Acme or its brains. Its subscription is cancelled right away, with no refund. This can't be undone.",
    );
  });

  test('the exact typed name gates deletion and pending deletion cannot close or submit twice', async () => {
    const h = mountGeneral();
    const dialog = await openDialog(h);
    expect(dialog.textContent).toContain(
      "Nobody can open Acme or its brains. This can't be undone.",
    );
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Copy workspace name' })).toBeTruthy();
    const field = within(dialog).getByRole('textbox', { name: 'Type Acme to confirm.' });
    const submit = within(dialog).getByRole('button', {
      name: 'Delete workspace',
    }) as HTMLButtonElement;
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    expect(submit.disabled).toBe(true);
    await h.user.fill(field, 'acme');
    expect(submit.disabled).toBe(true);
    await h.user.fill(field, 'Acme ');
    expect(submit.disabled).toBe(true);
    await h.user.fill(field, 'Acme');
    expect(submit.disabled).toBe(false);
    const held = h.fake.hold('workspaces.delete');
    await h.user.click(submit);
    await held.reached;
    expect(within(dialog).getByRole('button', { name: 'Deleting' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    held.release();
    await h.settled();
    expect(deletions(h)).toHaveLength(1);
    const [sent] = deletions(h);
    expect(new URL(sent?.url ?? '').searchParams.getAll('confirmation')).toEqual(['Acme']);
    expect(sent?.init.body ?? null).toBeNull();
    expect(await screen.findByText(exactTextContent('Acme deleted'))).toBeTruthy();
  });

  test.for([
    {
      answer: 'that is accepted',
      failure: null,
      workspaces: [ACME, GLOBEX, INITECH],
      landing: 'the workspace used last',
      at: '/initech',
      notice: 'Acme deleted',
    },
    {
      answer: 'of a workspace already gone, its subscription cancelled,',
      failure: {
        status: 404,
        applied: true,
        data: { subscriptionCanceled: true },
        message: 'Workspace unavailable.',
      },
      workspaces: [ACME],
      landing: 'setup',
      at: '/',
      notice:
        'This workspace is no longer available. Its subscription is already cancelled, with no refund.',
    },
    {
      answer: 'whose answer is lost',
      failure: { answer: 'none', applied: true },
      workspaces: [ACME, GLOBEX],
      landing: 'the workspace that remains',
      at: '/globex',
      notice: 'This workspace is no longer available.',
    },
  ] as const)(
    'a deletion $answer leaves for $landing and clears its caches and switcher',
    async ({ failure, workspaces, at, notice }) => {
      const h = mountRoute(workspaces);
      const keys = settingsKeys(SETTINGS_API_ACCOUNT.id);
      h.queries.setQueryData(keys.brain(DOCS.brainId), DOCS_BRAIN);
      h.queries.setQueryData(keys.brainMembers(DOCS.brainId), { old: true });
      const dialog = await openDialog(h);
      if (at === '/initech') rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, INITECH.workspaceId);
      if (failure !== null) h.fake.failNext('workspaces.delete', failure);
      await confirm(h, dialog);
      await vi.waitFor(() => expect(h.router.state.location.pathname).toBe(at));
      expect(await screen.findByText(exactTextContent(notice))).toBeTruthy();
      await h.settled();
      expect(screen.queryByText('Not saved')).toBeNull();
      expect(
        h.fake.requests.filter((request) => request.operation === 'workspaces.update'),
      ).toHaveLength(0);
      await h.user.click(screen.getByRole('button', { name: 'Choose a workspace' }));
      const choices = await screen.findByRole('menu', { name: 'Switch workspace' });
      for (const { name } of workspaces)
        expect(within(choices).queryByText(name) !== null, name).toBe(name !== 'Acme');
      expect(h.queries.getQueryData(keys.brain(DOCS.brainId))).toBeUndefined();
      expect(h.queries.getQueryData(keys.brainMembers(DOCS.brainId))).toBeUndefined();
      expect(h.queries.getQueryData(keys.brains(ACME.workspaceId))).toBeUndefined();
    },
  );

  test('each refusal says why in the dialog and what to do, is not sent again, and leaves the workspace and the typed name', async () => {
    const support = 'Contact support@openknowledge.com.';
    const cancelled = 'Its subscription is already cancelled, with no refund.';
    const accessBlocked =
      "This workspace can't be deleted until we fix a problem with access to one of its brains.";
    const refusals: readonly (Parameters<SettingsApiFake['failNext']>[1] & {
      readonly says: string;
    })[] = [
      {
        status: 409,
        data: { reason: 'workspace_deletion_limit', retryable: false },
        says: `This workspace exceeds the brain limit for deleting it here. ${support}`,
      },
      {
        status: 409,
        code: 'ADMINISTRATOR_REQUIRED',
        says: `The workspace wasn't deleted. ${support}`,
      },
      {
        status: 409,
        data: {
          reason: 'brain_access_blocked',
          retryable: false,
          brainId: '5f0c3a52-6c55-4d3e-9a43-8b1b7e0f2a10',
        },
        says: accessBlocked,
      },
      { status: 500, says: `The workspace wasn't deleted. ${support}` },
      {
        status: 409,
        data: { reason: 'brain_access_blocked', retryable: false },
        says: accessBlocked,
      },
      { status: 503, says: "The workspace wasn't deleted. Try again shortly." },
      {
        status: 409,
        data: { reason: 'billing_not_configured', retryable: false },
        says: `The workspace wasn't deleted. ${support}`,
      },
      {
        status: 503,
        code: 'DELETION_INCOMPLETE',
        data: { subscriptionCanceled: true },
        message: 'Workspace changes must finish.',
        says: `The workspace wasn't deleted. ${cancelled} Try again shortly.`,
      },
      {
        status: 400,
        data: { subscriptionCanceled: true },
        message: 'Workspace name changed.',
        says: `The workspace name has changed. ${cancelled} Reload the page and try again.`,
      },
      {
        status: 409,
        code: 'DELETION_FAILED',
        data: { subscriptionCanceled: true },
        message: 'Permission refused.',
        says: `The workspace wasn't deleted. ${cancelled} ${support}`,
      },
      {
        status: 409,
        code: 'BRAIN_ACCESS_BLOCKED',
        data: { subscriptionCanceled: true },
        message: `This brain's access can't change until a problem with an earlier access update to it is fixed. ${cancelled}`,
        says: `${accessBlocked} ${cancelled}`,
      },
      { status: 403, says: "You can't delete this workspace." },
      {
        status: 400,
        message: 'Workspace name changed.',
        says: 'The workspace name has changed. Reload the page to check.',
      },
      {
        status: 409,
        code: 'CONCURRENT_OPERATION',
        message: `Workspace changed. ${cancelled}`,
        says: "This workspace can't be deleted right now, because something in it is still changing, such as a brain being set up. Try again in a few minutes.",
      },
      {
        status: 409,
        data: { reason: 'principal_mismatch' },
        says: "The workspace couldn't be deleted. Try again.",
      },
      {
        status: 404,
        message: 'Route not found',
        says: "The workspace couldn't be deleted. Reload the page to check.",
      },
    ];
    const h = mountGeneral({
      brains: [
        { ...DOCS, status: 'pending' },
        {
          ...DOCS,
          brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7d',
          alias: 'old',
          status: 'suspended',
        },
      ],
    });
    const dialog = await openDialog(h);
    const field = within(dialog).getByRole('textbox', { name: 'Type Acme to confirm.' });
    await h.user.fill(field, 'Acme');

    for (const [index, { says, ...failure }] of refusals.entries()) {
      h.fake.failNext('workspaces.delete', failure);
      await h.user.keyboard('{Enter}');
      await expectDialogSays(dialog, says);
      expect.soft(deletions(h), says).toHaveLength(index + 1);
      expect.soft(field, says).toHaveValue('Acme');
    }
    await h.settled();
    expect(deletions(h)).toHaveLength(refusals.length);
    expect(h.fake.workspaces.map((entry) => entry.name)).toContain('Acme');

    routePublicApiRequests(window, (_scope, url, init) =>
      init.method === 'DELETE' && new URL(url).pathname === `/v1/workspaces/${ACME.workspaceId}`
        ? Promise.resolve(new Response('Internal server error', { status: 500 }))
        : fetch(url, init),
    );
    await h.user.keyboard('{Enter}');
    await waitFor(() =>
      expect(
        within(dialog).getByRole('alert').textContent,
        'a gateway that says nothing leaves it unclear',
      ).toBe("It isn't clear whether the workspace was deleted. Reload the page to check."),
    );
    expect(field).toHaveValue('Acme');
  });
});
