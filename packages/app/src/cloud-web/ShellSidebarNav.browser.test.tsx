import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import { localStorageNames } from '@/lib/browser-storage/web-storage';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
  withWorkspaceGrants,
} from '@/lib/data/settings-api.test-helper';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { ONBOARDING_CARD_STORAGE_KEY } from '@/lib/onboarding-card-store';
import { controlMinutes } from '@/lib/page-polling.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { FileAccess } from './file-access';
import type { ShellRouterContext } from './router-context';
import { ShellSidebarNav } from './ShellSidebarNav';
import { sidebarBrainMenuButton, sidebarBrainRowLocator } from './shell-brain-tree.test-helper';
import { shellQueries } from './shell-data';
import { THIS_COMPUTER_HOME_PATH } from './this-computer-paths';
import { ShellSignOutQuestions } from './use-shell-sign-out';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'member' as const };
const HANDBOOK = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'viewer' as const,
};

let fake: SettingsApiFake | undefined;

afterEach(() => {
  cleanup();
  queryClient.clear();
  fake?.uninstall();
  fake = undefined;
  for (const name of localStorageNames())
    if (name.endsWith(ONBOARDING_CARD_STORAGE_KEY)) localStorage.removeItem(name);
});

const SHARED_FILE: FileAccess = {
  kind: 'file',
  workspaceId: ACME.workspaceId,
  brainId: 'b000001e-0000-4000-8000-000000000000',
  documentId: '00000000-0000-4000-8000-0000000000f1',
  path: storedDocumentPath('launch-plan.md'),
  documentPath: 'launch-plan',
  docExt: '.md',
  principalId: 'usr_settings',
  capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }).capabilities,
};

function renderSidebarAt(
  path: string,
  {
    fileAccess = null,
    workspaces = [ACME],
    brains = fileAccess === null ? [HANDBOOK] : [],
    beforeRender = () => {},
    desktopWindow = false,
  }: {
    fileAccess?: FileAccess | null;
    workspaces?: readonly SettingsApiWorkspaceSeed[];
    brains?: readonly SettingsApiBrainSeed[];
    beforeRender?: (api: SettingsApiFake) => void;
    desktopWindow?: boolean;
  } = {},
) {
  installNotificationsApi();
  fake = installSettingsApi({ workspaces, brains });
  beforeRender(fake);
  const rootRoute = createRootRouteWithContext<Pick<ShellRouterContext, 'windowKind'>>()({
    component: () => (
      <ShellSignOutQuestions>
        <ShellSidebarProvider defaultOpen>
          <ShellSidebarNav settingsReturn={null} />
          <Outlet />
        </ShellSidebarProvider>
      </ShellSignOutQuestions>
    ),
  });
  const page = (title: string) => () => <h1>{title}</h1>;
  const brainRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/$workspace/$brain',
    validateSearch: brainSettingsSearch,
    beforeLoad: () => ({ access: fileAccess }),
    component: Outlet,
  });
  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: '/$workspace', component: page('Home') }),
    createRoute({
      getParentRoute: () => rootRoute,
      path: `${THIS_COMPUTER_HOME_PATH}/`,
      component: page('This computer'),
    }),
    brainRoute.addChildren([
      createRoute({ getParentRoute: () => brainRoute, path: '/', component: page('Project') }),
    ]),
    createRoute({
      getParentRoute: () => rootRoute,
      path: '/$workspace/~/settings/$',
      component: page('Workspace settings'),
    }),
  ]);
  const router = createRouter({
    routeTree,
    context: desktopWindow ? { windowKind: 'main' } : {},
    history: createMemoryHistory({ initialEntries: [path] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <BaseToaster />
    </QueryClientProvider>,
  );
  return router;
}

async function openSwitcher(name: string): Promise<void> {
  await userEvent.click(await screen.findByRole('button', { name }));
}

async function workspaceSettingsItem(): Promise<HTMLAnchorElement> {
  await openSwitcher('Workspace: Acme. Switch workspace');
  const item = await screen.findByRole('menuitem', { name: 'Workspace settings' });
  if (!(item instanceof HTMLAnchorElement)) throw new Error('Workspace settings is not a link');
  return item;
}

async function workspaceSidebarShown(): Promise<HTMLElement> {
  return screen.findByRole('link', { name: 'Home' });
}

describe('the sidebar Manage team link', () => {
  test.each(['owner', 'admin'] as const)(
    'sits under Home for a team workspace %s and opens the Members settings page',
    async (role) => {
      const router = renderSidebarAt('/acme', { workspaces: [{ ...ACME, role }] });
      await screen.findByRole('heading', { name: 'Home' });

      const link = await screen.findByRole('link', { name: 'Manage team' });
      const nav = screen.getByRole('navigation', { name: 'Workspace' });
      const items = [...nav.querySelectorAll('a, button')].map((item) => item.textContent?.trim());
      expect(items.indexOf('Manage team')).toBe(items.indexOf('Home') + 1);

      await userEvent.click(link);

      await screen.findByRole('heading', { name: 'Workspace settings' });
      expect(router.state.location.pathname).toBe('/acme/~/settings/members');
    },
  );

  test.each([
    { person: 'a member', workspace: ACME },
    {
      person: 'the owner of a personal workspace',
      workspace: { ...ACME, role: 'owner' as const, kind: 'personal' as const },
    },
  ])('is not offered to $person', async ({ workspace }) => {
    renderSidebarAt('/acme', { workspaces: [workspace] });
    await screen.findByRole('heading', { name: 'Home' });
    await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' });
    await workspaceSidebarShown();

    expect(screen.queryByRole('link', { name: 'Manage team' })).toBeNull();
  });
});

describe('a sidebar that stays open', () => {
  test('shows Manage team once the person may manage the team, and no longer after that', async () => {
    const minute = controlMinutes();
    renderSidebarAt('/acme');
    await workspaceSidebarShown();
    const link = () => screen.queryByRole('link', { name: 'Manage team' });
    expect(link()).toBeNull();

    const api = fake ?? expect.unreachable('the sidebar reads from a server');
    for (const canManageMembers of [true, false]) {
      api.workspaces = api.workspaces.map((entry) =>
        withWorkspaceGrants(entry, { canManageMembers }),
      );
      await minute();
      await waitFor(() => expect(link() !== null).toBe(canManageMembers));
    }
  });

  test('does not read the workspaces again for somebody who is in no team', async () => {
    const minute = controlMinutes();
    renderSidebarAt('/acme', { workspaces: [{ ...ACME, role: 'owner', kind: 'personal' }] });
    await workspaceSidebarShown();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const reads = () =>
      fake?.requests.filter(({ operation }) => operation === 'workspaces.list').length;
    const before = reads();

    await minute();
    await minute();

    expect(reads()).toBe(before);
  });
});

describe("the switcher's Workspace settings item", () => {
  test.each([
    { path: '/acme', heading: 'Home' },
    { path: '/acme/handbook/', heading: 'Project' },
  ])(
    'waits for workspace access before opening workspace settings from $path',
    async ({ path, heading }) => {
      const installed = Promise.withResolvers<ReturnType<SettingsApiFake['hold']>>();
      const router = renderSidebarAt(path, {
        beforeRender: (api) => {
          const pending = api.hold('workspaces.list');
          onTestFinished(pending.release);
          installed.resolve(pending);
        },
      });
      const pending = await installed.promise;
      await pending.reached;
      await screen.findByRole('heading', { name: heading });
      await openSwitcher('Choose a workspace');
      const waiting = await screen.findByRole('menuitem', { name: 'Workspace settings' });
      expect(waiting.getAttribute('aria-disabled')).toBe('true');
      expect(waiting.getAttribute('href')).toBeNull();

      waiting.click();
      await router.load();
      expect(router.history.location.pathname).toBe(path);

      pending.release();
      const ready = await waitFor(() => {
        const item = screen.getByRole('menuitem', { name: 'Workspace settings' });
        expect(item.getAttribute('href')).toBe('/acme/~/settings/members');
        return item;
      });
      await userEvent.click(ready);
      await screen.findByRole('heading', { name: 'Workspace settings' });
      expect(router.state.location.pathname).toBe('/acme/~/settings/members');
    },
  );

  test('inside a brain opens the workspace settings, not the brain’s, and is not shown as current', async () => {
    const router = renderSidebarAt('/acme/handbook/');
    await screen.findByRole('heading', { name: 'Project' });

    const link = await workspaceSettingsItem();
    await waitFor(() => expect(link.getAttribute('href')).toBe('/acme/~/settings/members'));
    expect(link.getAttribute('aria-current')).toBeNull();

    await userEvent.click(link);

    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });

  test('outside a brain opens the workspace settings, and Home is the current page', async () => {
    const router = renderSidebarAt('/acme');
    await screen.findByRole('heading', { name: 'Home' });

    const link = await workspaceSettingsItem();
    await waitFor(() => expect(link.getAttribute('href')).toBe('/acme/~/settings/members'));
    expect(link.getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBe('page');

    await userEvent.click(link);

    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });

  test('with only a shared file open, opens the workspace settings rather than the brain’s', async () => {
    const router = renderSidebarAt('/acme/private/#/launch-plan', { fileAccess: SHARED_FILE });
    await screen.findByRole('heading', { name: 'Project' });

    const link = await workspaceSettingsItem();
    await waitFor(() => expect(link.getAttribute('href')).toBe('/acme/~/settings/members'));

    await userEvent.click(link);

    await screen.findByRole('heading', { name: 'Workspace settings' });
    expect(router.state.location.pathname).toBe('/acme/~/settings/members');
  });
});

describe("a brain row's menu", () => {
  const WIKI = {
    brainId: 'b0000019-0000-4000-8000-000000000001',
    workspaceId: ACME.workspaceId,
    name: 'Wiki',
    alias: 'wiki',
  };

  async function openWikiMenu() {
    await userEvent.hover(sidebarBrainRowLocator(WIKI.name));
    await userEvent.click(await waitFor(sidebarBrainMenuButton));
    await screen.findByRole('menu');
  }

  test('opens the settings of its own brain while another brain is shown, at General from Settings and at People and access from Manage access', async () => {
    const router = renderSidebarAt('/acme/handbook/', { brains: [HANDBOOK, WIKI] });

    await openWikiMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Settings' }));
    await waitFor(() => expect(router.state.location.href).toBe('/acme/wiki/?settings=general'));

    await router.navigate({ href: '/acme/handbook/' });
    await openWikiMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Manage access' }));
    await waitFor(() => expect(router.state.location.href).toBe('/acme/wiki/?settings=people'));
  });

  test('offers no Manage access in a personal workspace', async () => {
    renderSidebarAt('/acme/handbook/', {
      workspaces: [{ ...ACME, role: 'owner', kind: 'personal' }],
      brains: [HANDBOOK, WIKI],
    });

    await openWikiMenu();

    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Settings',
      'Open in new tab',
    ]);
  });
});

describe('with brain settings open', () => {
  test('the sidebar stays the workspace sidebar, with no settings list or way back in it', async () => {
    renderSidebarAt('/acme/handbook/?settings=general');
    await screen.findByRole('heading', { name: 'Project' });

    expect(await workspaceSidebarShown()).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Back to brain' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Back to workspace settings' })).toBeNull();
  });
});

describe('the onboarding checklist', () => {
  const GLOBEX = {
    workspaceId: 'ws_globex',
    name: 'Globex',
    alias: 'globex',
    role: 'member' as const,
  };
  const EMPTY_HANDBOOK = { ...HANDBOOK, storedBytes: { text: 0, files: 0 } };
  const WRITTEN_HANDBOOK = { ...HANDBOOK, storedBytes: { text: 12, files: 0 } };
  const checklist = () => page.getByRole('region', { name: 'Get set up' });
  const rows = () =>
    checklist()
      .getByRole('listitem')
      .elements()
      .map((row) => row.textContent);

  function usageRead(workspaceId: string) {
    return queryClient.getQueryState(
      shellQueries(SETTINGS_API_ACCOUNT.id).workspaceUsage(workspaceId).queryKey,
    )?.status;
  }

  test('shows on the home of a workspace that has nothing in it yet', async () => {
    renderSidebarAt('/acme', { brains: [] });
    await expect.element(checklist()).toBeVisible();
    expect(checklist().element().closest('[data-slot="sidebar-footer"]')).not.toBeNull();
    expect(rows()).toEqual(['Create a brain', 'Create a file', 'Use with agents']);
  });

  test('counts a brain with nothing in it', async () => {
    renderSidebarAt('/acme', { brains: [EMPTY_HANDBOOK] });
    await expect.element(checklist()).toBeVisible();
    await expect
      .poll(rows)
      .toEqual(['Completed: Create a brain', 'Create a file', 'Use with agents']);
  });

  test('never shows in a workspace that already has files', async () => {
    renderSidebarAt('/acme', { brains: [WRITTEN_HANDBOOK] });
    await expect.poll(() => usageRead(ACME.workspaceId)).toBe('success');
    await workspaceSidebarShown();
    expect(checklist().query()).toBeNull();
  });

  test('never shows to someone who cannot create a brain, and reads nothing for it', async () => {
    renderSidebarAt('/acme', { workspaces: [{ ...ACME, canCreateBrains: false }], brains: [] });
    const queries = shellQueries(SETTINGS_API_ACCOUNT.id);
    await expect
      .poll(() => queryClient.getQueryState(queries.brains(ACME.workspaceId).queryKey)?.status)
      .toBe('success');
    await expect
      .poll(() => queryClient.getQueryState(queries.workspaces().queryKey)?.status)
      .toBe('success');
    expect(usageRead(ACME.workspaceId)).not.toBe('success');
    await workspaceSidebarShown();
    expect(checklist().query()).toBeNull();
  });

  test('does not show while it cannot tell whether the workspace has files', async () => {
    renderSidebarAt('/acme', {
      brains: [],
      beforeRender: (api) => {
        onTestFinished(api.failEvery('workspaces.get', { status: 403 }));
      },
    });
    await expect.poll(() => usageRead(ACME.workspaceId)).toBe('error');
    await workspaceSidebarShown();
    expect(checklist().query()).toBeNull();
  });

  test('stays out of workspace settings', async () => {
    renderSidebarAt('/acme', { brains: [] });
    await expect.element(checklist()).toBeVisible();
    await userEvent.click(await workspaceSettingsItem());
    await screen.findByRole('heading', { name: 'Workspace settings' });
    await expect.element(checklist()).not.toBeInTheDocument();
  });

  test('dismissing it in one workspace leaves the others alone, and it stays dismissed', async () => {
    const workspaces = [ACME, GLOBEX];
    const router = renderSidebarAt('/acme', { workspaces, brains: [] });
    await expect.element(checklist()).toBeVisible();
    await checklist().getByRole('button', { name: 'Dismiss' }).click();
    await expect.element(checklist()).not.toBeInTheDocument();

    await router.navigate({ href: '/globex' });
    await expect.element(checklist()).toBeVisible();

    await router.navigate({ href: '/acme' });
    await expect.element(checklist()).not.toBeInTheDocument();
  });

  test('on this computer shows the checklist for the brains kept here, not the workspace one', async () => {
    installDesktopBridgeStandIn({ windowKind: 'main', answers: { recentBrains: () => [] } });
    queryClient.setQueryData(thisComputerBrainsReadOptions().queryKey, []);
    renderSidebarAt(`${THIS_COMPUTER_HOME_PATH}/`, {
      desktopWindow: true,
      brains: [WRITTEN_HANDBOOK],
    });
    await screen.findByRole('button', { name: /^Account menu for / });

    await expect.element(checklist()).toBeVisible();
    expect(checklist().element().closest('[data-slot="sidebar-footer"]')).not.toBeNull();
    expect(rows().slice(0, 2)).toEqual(['Create a brain', 'Create a file']);
  });
});
