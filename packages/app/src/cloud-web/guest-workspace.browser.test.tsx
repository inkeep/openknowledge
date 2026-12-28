import { act, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BannerToaster, closeBannerToasts } from '@/components/header-banner-toast.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const REVIEW_CREW = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };
const GLOBEX = { workspaceId: 'ws_globex', alias: 'globex', name: 'Globex' };

function sharedFile(title: string, workspace = REVIEW_CREW) {
  return {
    id: `00000000-0000-4000-8000-${title.length.toString().padStart(12, '0')}`,
    brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
    title,
    sharedBy: {
      id: 'user-sharer',
      name: 'lead@review.test',
      image: null,
      email: 'sharer@example.test',
    },
    etag: '"grant_1"',
    sharedAt: '2026-11-03T14:29:52.642Z',
    createdAt: '2026-11-03T14:29:52.642Z',
    workspaceId: workspace.workspaceId,
    workspaceAlias: workspace.alias,
    workspaceName: workspace.name,
    workspaceStanding: 'guest' as const,
    url: `https://example.com/${workspace.alias}/handbook/~/guides/${title}`,
  };
}

function memberOfAcmeSharedWith(
  ...pages: NonNullable<SettingsApiOptions['sharedFilePages']>
): SettingsApiOptions {
  return { workspaces: [ACME], brains: [], sharedFilePages: pages };
}

const CEDAR_EAST = sharedFile('east-guide', {
  workspaceId: 'ws_cedar_east',
  alias: 'cedar-2',
  name: 'Cedar',
});
const CEDAR_WEST = sharedFile('west-handbook', {
  workspaceId: 'ws_cedar_west',
  alias: 'cedar-3',
  name: 'Cedar',
});
const SAME_NAMED_GUEST_FILES = [CEDAR_EAST, CEDAR_WEST];

async function openGuestGroupFromAcme() {
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' }),
  );
  return within(await screen.findByRole('group', { name: 'Shared with you' }));
}

function optionForWorkspace(options: readonly HTMLElement[], alias: string) {
  const option = options.find(
    (row) => row instanceof HTMLAnchorElement && row.pathname.split('/')[1] === alias,
  );
  assert(option, `The picker offers a destination in /${alias}`);
  return option;
}

function expectGuestDestination(label: HTMLElement, alias: string) {
  const otherAlias =
    alias === CEDAR_EAST.workspaceAlias ? CEDAR_WEST.workspaceAlias : CEDAR_EAST.workspaceAlias;
  expect.soft(label.innerText, `Visible label for /${alias}`).toContain(alias);
  expect.soft(label, `Accessible name for /${alias}`).toHaveAccessibleName(new RegExp(alias));
  expect.soft(label.innerText, `Visible label for /${alias}`).not.toContain(otherAlias);
  expect
    .soft(label, `Accessible name for /${alias}`)
    .not.toHaveAccessibleName(new RegExp(otherAlias));
}

afterEach(cleanupCloudWeb);
afterEach(closeBannerToasts);

describe('guest workspaces', () => {
  function guestEditor(readOnly: boolean) {
    const brainId = '11111111-2222-4333-8444-555555555555';
    return renderCloudWebAt('/review-crew/launch/', {
      workspaces: [ACME],
      brains: [
        {
          brainId,
          workspaceId: REVIEW_CREW.workspaceId,
          guestWorkspace: { ...REVIEW_CREW, readOnly },
          alias: 'launch',
          name: 'Spring launch',
          role: 'editor',
        },
      ],
      sharedFilePages: [[sharedFile('Outline')]],
      trash: {
        [brainId]: {
          entries: [
            {
              id: 'trash-guide',
              kind: 'document',
              path: 'guide.md',
              fileCount: 1,
              bytes: 100,
              createdAt: '2026-11-01T00:00:00.000Z',
              deletedAt: '2026-11-01T00:00:00.000Z',
              expiresAt: '2026-11-08T00:00:00.000Z',
            },
          ],
        },
      },
    });
  }
  test('a Guest Editor leaves a read-only brain with fresh terms, keeping a shared page', async () => {
    renderWithI18n(<BannerToaster />);
    const shell = guestEditor(true);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Workspace sidebar', expanded: false }),
    );
    const trigger = await screen.findByRole('button', { name: 'My access to Spring launch' });
    await screen.findByText(
      'This brain is read-only. Contact the workspace owner to restore editing.',
    );
    expect(screen.queryByRole('link', { name: 'Brain settings' })).toBeNull();
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByText(/My access.*Editor/);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Leave brain' }));
    const leave = await screen.findByRole('alertdialog', { name: 'Leave Spring launch?' });
    expect(leave).not.toHaveAccessibleDescription();
    await Promise.all(
      leave.getAnimations({ subtree: true }).map((animation) => animation.finished),
    );
    expect((await axe.run(leave)).violations).toEqual([]);
    await userEvent.click(within(leave).getByRole('button', { name: 'Leave brain' }));
    await shell.shownAt('/review-crew');
    await screen.findByRole('dialog', { name: 'You left Spring launch' });
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
    expect(shell.fake.requests.find((r) => r.operation === 'brains.leave')?.body).toEqual({
      ifMatch: expect.any(String),
    });
    expect(
      within(await screen.findByRole('region', { name: 'Shared pages' })).getByRole('link', {
        name: 'Outline',
      }),
    ).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Spring launch' })).toBeNull();
    expect(
      shell.fake.requests.filter((r) =>
        ['brains.members.list', 'brains.audience.get', 'workspaces.get'].includes(r.operation),
      ),
    ).toEqual([]);
  });
  const springLaunch = {
    brainId: '11111111-2222-4333-8444-555555555555',
    workspaceId: REVIEW_CREW.workspaceId,
    guestWorkspace: REVIEW_CREW,
    alias: 'launch',
    name: 'Spring launch',
    role: 'viewer' as const,
  };
  const brandGuide = {
    ...springLaunch,
    brainId: '22222222-2222-4333-8444-555555555555',
    alias: 'brand',
    name: 'Brand guide',
  };
  const globexBrain = { ...brandGuide, workspaceId: GLOBEX.workspaceId, guestWorkspace: GLOBEX };
  const personal = { ...ACME, kind: 'personal' as const };

  async function leaveSpringLaunch() {
    await userEvent.click(
      await screen.findByRole('button', { name: 'My access to Spring launch' }),
    );
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Leave brain' }));
    const leave = await screen.findByRole('alertdialog', { name: 'Leave Spring launch?' });
    await userEvent.click(within(leave).getByRole('button', { name: 'Leave brain' }));
    await waitFor(() => expect(leave.isConnected).toBe(false));
  }
  test.each([
    { path: '/review-crew/launch/', workspaces: [personal], others: [], destination: '/acme' },
    { path: '/review-crew', workspaces: [personal], others: [globexBrain], destination: '/acme' },
    { path: '/review-crew', workspaces: [], others: [globexBrain], destination: '/globex' },
    {
      path: '/review-crew/launch/',
      workspaces: [personal],
      others: [brandGuide],
      destination: '/review-crew',
    },
  ])(
    'leaving Spring launch from $path lands on $destination',
    async ({ path, workspaces, others, destination }) => {
      const shell = renderCloudWebAt(path, {
        workspaces,
        brains: [springLaunch, ...others],
        sharedFilePages: workspaces.length ? [[sharedFile('Guide', GLOBEX)]] : [],
      });
      if (path === '/review-crew/launch/') {
        await userEvent.click(
          await screen.findByRole('button', { name: 'Workspace sidebar', expanded: false }),
        );
      }
      await leaveSpringLaunch();
      await shell.shownAt(destination);
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
    },
  );
  test.each([
    { pages: [], destination: '/acme' },
    { pages: [sharedFile('Outline')], destination: '/review-crew' },
  ])(
    'leaving while shared pages are loading lands on $destination',
    async ({ pages, destination }) => {
      let pending: ReturnType<SettingsApiFake['hold']> | undefined;
      const shell = renderCloudWebAt(
        '/review-crew',
        { workspaces: [personal], brains: [springLaunch], sharedFilePages: [pages] },
        undefined,
        (fake) => {
          pending = fake.hold('me.sharedDocuments.list');
        },
      );
      assert(pending);
      try {
        await pending.reached;
        await leaveSpringLaunch();
        expect(shell.router.state.location.pathname).toBe('/review-crew');
      } finally {
        pending.release();
      }
      if (pages.length > 0) await screen.findByRole('region', { name: 'Shared pages' });
      await shell.shownAt(destination);
    },
  );
  async function openGuestHomeWithNoSharedPages() {
    const shell = renderCloudWebAt('/review-crew', {
      workspaces: [personal],
      brains: [springLaunch],
    });
    await screen.findByRole('button', { name: 'My access to Spring launch' });
    await expect.poll(() => queryClient.isFetching()).toBe(0);
    return shell;
  }

  test('a page shared since the last read keeps the guest in the workspace', async () => {
    const shell = await openGuestHomeWithNoSharedPages();
    shell.fake.sharedFilePages = [[sharedFile('Outline')]];
    await leaveSpringLaunch();
    await screen.findByRole('region', { name: 'Shared pages' });
    await shell.shownAt('/review-crew');
  });
  test('a late shared pages response respects navigation after leaving', async () => {
    const shell = await openGuestHomeWithNoSharedPages();
    const refresh = shell.fake.hold('me.sharedDocuments.list');
    try {
      await leaveSpringLaunch();
      await refresh.reached;
      await act(() => shell.router.navigate({ to: '/~/account/appearance' }));
    } finally {
      refresh.release();
    }
    await expect.poll(() => queryClient.isFetching()).toBe(0);
    expect(shell.router.state.location.pathname).toBe('/~/account/appearance');
  });
  test('leaving the only listed brain stays in the workspace while its shared pages cannot be read', async () => {
    const outline = sharedFile('Outline');
    const shell = renderCloudWebAt(
      '/review-crew',
      {
        ...memberOfAcmeSharedWith([outline]),
        brains: [springLaunch],
      },
      undefined,
      (fake) => fake.failEvery('me.sharedDocuments.list', { status: 403 }),
    );
    await leaveSpringLaunch();
    await screen.findByRole('heading', { name: "Couldn't load shared brains and pages." });
    expect(
      within(screen.getByRole('main')).getByRole('button', { name: 'Report a bug' }),
    ).toBeVisible();
    await expect.poll(() => queryClient.isMutating() + queryClient.isFetching()).toBe(0);
    expect(shell.router.state.location.pathname).toBe('/review-crew');
  });

  test.each(['/acme', '/review-crew/brand/'])(
    'a leave that finishes after you went to %s keeps you there and says it worked',
    async (elsewhere) => {
      renderWithI18n(<BannerToaster />);
      const shell = renderCloudWebAt('/review-crew/launch/', {
        workspaces: [ACME],
        brains: [springLaunch, brandGuide],
      });
      await userEvent.click(
        await screen.findByRole('button', { name: 'Workspace sidebar', expanded: false }),
      );
      await userEvent.click(
        await screen.findByRole('button', { name: 'My access to Spring launch' }),
      );
      await userEvent.click(await screen.findByRole('menuitem', { name: 'Leave brain' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Leave Spring launch?' });
      const leave = shell.fake.hold('brains.leave');
      onTestFinished(() => leave.release());
      await userEvent.click(within(dialog).getByRole('button', { name: 'Leave brain' }));
      await leave.reached;
      await act(() => shell.router.navigate({ href: elsewhere }));
      await shell.shownAt(elsewhere);
      const visited: string[] = [];
      onTestFinished(
        shell.router.subscribe('onBeforeNavigate', ({ toLocation }) => {
          visited.push(toLocation.pathname);
        }),
      );

      leave.release();

      await screen.findByRole('dialog', { name: 'You left Spring launch' });
      await expect.poll(() => queryClient.isMutating() + queryClient.isFetching()).toBe(0);
      expect(visited).toEqual([]);
      expect(shell.router.state.location.pathname).toBe(elsewhere);
    },
  );

  test('retrying shared brains from the sidebar keeps focus when only pages are shared', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('Outline')]),
      undefined,
      (fake) => fake.failNext('brains.discover', { status: 403 }),
    );
    const retry = page.getByRole('navigation').getByRole('button', { name: 'Try again' });
    await retry.click();
    await expect.element(retry).not.toBeInTheDocument();
    expect(shell.fake.requests.filter((r) => r.operation === 'brains.discover')).toHaveLength(2);
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  test('a Guest Editor can restore trash without People, Audience or permanent delete', async () => {
    const shell = guestEditor(false);
    await act(() => shell.router.navigate({ href: '/review-crew/launch/?settings=trash' }));
    const dialog = await screen.findByRole('dialog', { name: 'Trash' });
    const restore = await within(dialog).findByRole('button', { name: /Restore guide/ });
    expect(
      within(dialog).queryByRole('button', { name: /Empty trash|Permanently delete/ }),
    ).toBeNull();
    expect(within(dialog).queryByText('People and access')).toBeNull();
    await userEvent.click(restore);
    await within(dialog).findByText('Nothing in the trash');
    expect(shell.fake.requests.filter((r) => r.operation === 'brains.trash.restore')).toHaveLength(
      1,
    );
    expect(
      shell.fake.requests.filter((r) =>
        ['brains.members.list', 'brains.audience.get', 'workspaces.get'].includes(r.operation),
      ),
    ).toEqual([]);
  });
  test('the keyboard palette on guest Home opens a brain across workspaces while searching pages only here', async () => {
    const launch = {
      brainId: '11111111-2222-4333-8444-555555555555',
      workspaceId: REVIEW_CREW.workspaceId,
      guestWorkspace: REVIEW_CREW,
      alias: 'launch',
      name: 'Spring launch',
    };
    const studio = {
      brainId: '22222222-2222-4333-8444-555555555555',
      workspaceId: GLOBEX.workspaceId,
      guestWorkspace: GLOBEX,
      alias: 'launch',
      name: 'Spring launch',
    };
    const shell = renderCloudWebAt('/review-crew', {
      workspaces: [ACME],
      brains: [
        launch,
        studio,
        {
          brainId: '33333333-2222-4333-8444-555555555555',
          workspaceId: ACME.workspaceId,
          name: 'Launch plans',
          alias: 'plans',
        },
      ],
    });
    const searchedBrains = () =>
      shell.fake.requests.flatMap(({ operation, params }) =>
        operation === 'brains.search' ? [params.brainId] : [],
      );
    await expect.element(page.getByRole('region', { name: 'Shared brains' })).toBeVisible();
    await userEvent.keyboard(`{${primaryModifierKey()}>}k{/${primaryModifierKey()}}`);
    const dialog = page.getByRole('dialog', { name: 'Search', exact: true });
    await dialog.getByRole('combobox').fill('launch');
    const results = dialog.getByRole('group', { name: 'Open brain', exact: true });
    await expect.element(results.getByRole('option', { name: /Launch plans.*Acme/ })).toBeVisible();
    await expect
      .element(results.getByRole('option', { name: /Spring launch.*Review Crew/ }))
      .toBeVisible();
    await expect.poll(searchedBrains).toContain(launch.brainId);
    await results.getByRole('option', { name: /Spring launch.*Globex/ }).click();
    await shell.shownAt('/globex/launch/');
    await expect
      .poll(() => shell.fake.brains.get(studio.brainId)?.lastOpenedAt)
      .toBeTypeOf('string');
    expect(new Set(searchedBrains())).toEqual(new Set([launch.brainId]));
    expect(
      shell.fake.requests.filter(
        (r) =>
          r.operation === 'workspaces.get' ||
          r.operation === 'brains.members.list' ||
          r.operation === 'brains.audience.get',
      ),
    ).toEqual([]);
  });

  test.each([
    ['editor', true, 'Editor', true],
    ['viewer', true, 'Viewer', false],
    ['editor', false, 'Editor', false],
  ] as const)(
    'Guest Home explains read-only access for %s when read-only is %s',
    async (role, readOnly, badge, showsNotice) => {
      const shell = renderCloudWebAt('/review-crew', {
        workspaces: [],
        brains: [
          {
            brainId: '11111111-2222-4333-8444-555555555555',
            workspaceId: REVIEW_CREW.workspaceId,
            guestWorkspace: { ...REVIEW_CREW, readOnly },
            alias: 'launch',
            name: 'Spring launch',
            role,
          },
        ],
      });
      await shell.shownAt('/review-crew');
      const section = await screen.findByRole('region', { name: 'Shared brains' });
      expect(within(section).getByText(badge)).toBeVisible();
      const notice = screen.queryByText(
        'This workspace is read-only. Contact the workspace owner.',
      );
      if (showsNotice) expect(notice).toBeVisible();
      else expect(notice).toBeNull();
    },
  );

  test('a mixed guest Home keeps both roles and loses its switcher entry with the final grant', async () => {
    const launchId = '11111111-2222-4333-8444-555555555555';
    const shell = renderCloudWebAt('/acme', {
      ...memberOfAcmeSharedWith([
        { ...sharedFile('Outline'), sharedBy: null },
        {
          ...sharedFile('Timeline'),
          brainId: launchId,
          url: 'https://example.com/review-crew/launch/~/guides/Timeline',
        },
      ]),
      brains: [
        {
          brainId: launchId,
          workspaceId: REVIEW_CREW.workspaceId,
          guestWorkspace: REVIEW_CREW,
          alias: 'launch',
          name: 'Spring launch',
          role: 'editor',
        },
        {
          brainId: '22222222-2222-4333-8444-555555555555',
          workspaceId: REVIEW_CREW.workspaceId,
          guestWorkspace: REVIEW_CREW,
          alias: 'brand',
          name: 'Brand guide',
          role: 'viewer',
        },
      ],
    });
    const group = await openGuestGroupFromAcme();
    await userEvent.click(await group.findByRole('menuitem', { name: /Review Crew/ }));
    await shell.shownAt('/review-crew');
    const brains = page.getByRole('region', { name: 'Shared brains' });
    await expect
      .element(brains.getByRole('link', { name: 'Spring launch' }))
      .toHaveAttribute('href', '/review-crew/launch/');
    await expect.element(brains.getByText('Editor')).toBeVisible();
    await expect.element(brains.getByText('Viewer')).toBeVisible();
    const listed = page
      .getByRole('list', { name: 'Shared brains' })
      .getByRole('link', { name: 'Spring launch' });
    await expect.element(listed).toBeVisible();
    await expect.element(listed.getByText('Spring launch')).toHaveAttribute('translate', 'no');
    await expect
      .element(page.getByRole('list', { name: 'Shared pages' }).getByText('Outline'))
      .toHaveAttribute('translate', 'no');
    const pages = page.getByRole('region', { name: 'Shared pages' });
    await expect.element(pages.getByRole('link', { name: 'Outline' })).toBeVisible();
    const cards = pages.getByRole('listitem');
    await expect.element(cards.filter({ hasText: 'Outline' }).getByText('Viewer')).toBeVisible();
    await expect.element(cards.filter({ hasText: 'Timeline' }).getByText('Editor')).toBeVisible();
    shell.fake.sharedFilePages = [[]];
    await queryClient.invalidateQueries({ predicate: (q) => q.queryKey.includes('shared-files') });
    await expect.element(pages).not.toBeInTheDocument();
    await expect.element(brains.getByText('Brand guide')).toBeVisible();
    shell.fake.brains.clear();
    await queryClient.refetchQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).discoveredBrains(),
    });
    await expect.element(page.getByText(/Nothing's shared with you in/)).toBeVisible();
    await page.getByRole('button', { name: /Review Crew, as a guest/ }).click();
    await expect.element(page.getByRole('menuitem', { name: /Acme/ })).toBeVisible();
    await expect
      .element(page.getByRole('menuitem', { name: /Review Crew/ }))
      .not.toBeInTheDocument();
  });

  test.each([
    ['brains.discover', 'Shared pages', 'Outline'],
    ['me.sharedDocuments.list', 'Shared brains', 'Spring launch'],
  ] as const)(
    'guest Home still opens what loaded when %s fails',
    async (operation, region, link) => {
      const outline = sharedFile('Outline');
      const shell = renderCloudWebAt(
        '/review-crew',
        {
          ...memberOfAcmeSharedWith([outline]),
          brains: [
            {
              brainId: outline.brainId,
              workspaceId: REVIEW_CREW.workspaceId,
              guestWorkspace: REVIEW_CREW,
              alias: 'handbook',
              name: 'Spring launch',
              role: 'editor',
            },
          ],
        },
        undefined,
        (fake) => fake.failNext(operation, { status: 403 }),
      );
      await shell.shownAt('/review-crew');
      const section = page.getByRole('region', { name: region });
      await expect.element(section.getByRole('link', { name: link })).toBeVisible();
      expect(shell.fake.requests.map((r) => r.operation)).toContain(operation);
      if (operation === 'brains.discover') {
        const queryKey = settingsKeys(SETTINGS_API_ACCOUNT.id).discoveredBrains();
        await expect.poll(() => queryClient.getQueryState(queryKey)?.status).toBe('error');
        expect(section.element().textContent).not.toMatch(/Viewer|Editor/);
      }
      const missing = page.getByRole('region', {
        name: operation === 'brains.discover' ? 'Shared brains' : 'Shared pages',
      });
      const retry = missing.getByRole('button', { name: 'Try again' });
      await expect.element(retry).toBeVisible();
      const reread = shell.fake.hold(operation, { phase: 'answer' });
      onTestFinished(() => reread.release());
      await retry.click();
      await reread.reached;
      await expect.element(retry).toHaveFocus();
      await expect.element(section.getByRole('link', { name: link })).toBeVisible();
      reread.release();
      await expect
        .element(
          missing.getByRole('link', {
            name: operation === 'brains.discover' ? 'Spring launch' : 'Outline',
          }),
        )
        .toBeVisible();
      await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
      await expect.element(section.getByRole('link', { name: link })).toBeVisible();
      if (operation === 'brains.discover')
        await expect.element(section.getByText('Editor')).toBeVisible();
    },
  );

  test('a workspace that shared files with a non-member opens as its guest Home', async () => {
    let brainRead: ReturnType<SettingsApiFake['hold']> | undefined;
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq'), sharedFile('welcome-guide')]),
      undefined,
      (fake) => {
        brainRead = fake.hold('brains.discover');
      },
    );
    assert(brainRead);
    await brainRead.reached;
    await shell.shownAt('/review-crew');

    await screen.findByText(
      (_, element) => element?.textContent === "You're a guest in Review Crew.",
      { selector: 'p' },
    );
    const cards = within(await screen.findByRole('region', { name: 'Shared pages' }));
    expect(cards.getByRole('link', { name: 'pricing-faq' }).getAttribute('href')).toBe(
      '/review-crew/handbook/~/guides/pricing-faq',
    );
    expect(cards.getByRole('link', { name: 'welcome-guide' })).toBeTruthy();
    expect(cards.queryAllByText(/Viewer|Editor/)).toHaveLength(0);
    brainRead.release();
    expect(await cards.findAllByText('Viewer')).toHaveLength(2);
  });

  test.each([
    ['a page', { workspaces: [ACME], sharedFilePages: [[sharedFile('Outline')]] }],
    ['a brain', { workspaces: [ACME], brains: [springLaunch] }],
  ])(
    "a workspace's address by id opens its guest Home for someone it shared %s with",
    async (_shared, seeds) => {
      const shell = renderCloudWebAt('/~/workspaces/ws_review', seeds);
      await shell.shownAt('/review-crew');
    },
  );

  test('a guest who arrives with a reason waits for their access instead of landing on the guest Home', async () => {
    const seeds = { workspaces: [ACME], sharedFilePages: [[sharedFile('Outline')]] };
    const shell = renderCloudWebAt('/~/workspaces/ws_review?arrival=joined', seeds);
    expect(await screen.findByText(/^You joined the workspace\./)).toBeVisible();
    expect(shell.router.state.location.pathname).toBe('/~/workspaces/ws_review');
  });

  test("a workspace's address by id offers a retry when what is shared with them could not be read", async () => {
    const seeds = { workspaces: [ACME], sharedFilePages: [[sharedFile('Outline')]] };
    renderCloudWebAt('/~/workspaces/ws_review', seeds, undefined, (fake) =>
      fake.failNext('me.sharedDocuments.list', { status: 403 }),
    );
    expect(
      await screen.findByRole('heading', { name: "Brains couldn't be loaded." }),
    ).toBeVisible();
  });

  test('the switcher names the guest workspace and lists it under Shared with you', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');

    const trigger = await screen.findByRole('button', {
      name: 'Workspace: Review Crew, as a guest. Switch workspace',
    });
    await userEvent.click(trigger);
    const group = await screen.findByRole('group', { name: 'Shared with you' });
    const guest = within(group).getByRole('menuitem', { name: /Review Crew/ });
    expect(guest.dataset.current).toBe('true');
    expect(guest.textContent).toContain('Current workspace');
    expect(screen.getByRole('menuitem', { name: /Acme/ }).dataset.current).toBeUndefined();
    expect(screen.getByRole('menuitem', { name: /create workspace/i })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Workspace settings' })).toBeNull();
  });

  test('a member workspace Home shows no files shared from other workspaces', async () => {
    const shell = renderCloudWebAt('/acme', memberOfAcmeSharedWith([sharedFile('pricing-faq')]));
    await shell.shownAt('/acme');

    await userEvent.click(await screen.findByRole('button', { name: /Workspace: Acme/ }));
    await screen.findByRole('group', { name: 'Shared with you' });
    await screen.findByRole('heading', { level: 1, hidden: true });
    expect(screen.queryByRole('region', { name: 'Shared with you' })).toBeNull();
  });

  test('a guest workspace whose files are only on a later page of shared files is still listed', async () => {
    const shell = renderCloudWebAt(
      '/acme',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')], [], [sharedFile('partner-api', GLOBEX)]),
    );
    await shell.shownAt('/acme');

    await userEvent.click(await screen.findByRole('button', { name: /Workspace: Acme/ }));
    const group = await screen.findByRole('group', { name: 'Shared with you' });
    await waitFor(() =>
      expect(within(group).getByRole('menuitem', { name: /Globex/ })).toBeTruthy(),
    );
    expect(within(group).getByRole('menuitem', { name: /Review Crew/ })).toBeTruthy();
  });

  test('opening a file that is no longer shared shows the no-access page and reads Shared with you again', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');
    const cards = within(await screen.findByRole('region', { name: 'Shared pages' }));
    const card = await cards.findByRole('link', { name: 'pricing-faq' });
    const sharedFileReads = () =>
      shell.fake.requests.filter(({ operation }) => operation === 'me.sharedDocuments.list').length;
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    const before = sharedFileReads();
    shell.fake.sharedFilePages = [[]];

    await userEvent.click(card);

    await screen.findByText("This page isn't available");
    await waitFor(() => expect(sharedFileReads()).toBeGreaterThan(before));
    await waitFor(() =>
      expect(
        queryClient
          .getQueriesData({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
          .flatMap(([, data]) => (data === undefined ? [] : [data])),
      ).toEqual([{ items: [] }]),
    );
  });

  test('a refusal that lands while the first read of Shared with you is on its way reads the list again once that read ends', async () => {
    const firstRead: ReturnType<SettingsApiFake['hold']>[] = [];
    const shell = renderCloudWebAt(
      '/acme',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
      undefined,
      (fake) => {
        firstRead.push(fake.hold('me.sharedDocuments.list'));
      },
    );
    const [held] = firstRead;
    assert(held, 'the first read of Shared with you is held');
    await held.reached;
    shell.fake.sharedFilePages = [[]];

    act(() => shell.router.history.push('/review-crew/handbook/~/guides/pricing-faq'));
    await screen.findByText("This page isn't available");
    held.release();

    await waitFor(() =>
      expect(
        queryClient
          .getQueriesData({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
          .flatMap(([, data]) => (data === undefined ? [] : [data])),
      ).toEqual([{ items: [] }]),
    );
  });

  test('a guest Home whose last file is unshared says so and keeps the workspace in the switcher', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');
    await screen.findByRole('region', { name: 'Shared pages' });

    shell.fake.sharedFilePages = [[]];
    await queryClient.invalidateQueries({
      predicate: (query) => query.queryKey.includes('shared-files'),
    });

    const empty = await screen.findByText(
      (_, element) => element?.textContent === "Nothing's shared with you in Review Crew anymore",
      { selector: 'p' },
    );
    expect(empty.closest('[role="status"]')).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Workspace: Review Crew, as a guest. Switch workspace' }),
    ).toBeTruthy();
  });
});

describe('same-named workspaces in the switcher', () => {
  test('each guest option identifies the destination it opens', async () => {
    renderCloudWebAt('/acme', memberOfAcmeSharedWith(SAME_NAMED_GUEST_FILES));
    const guests = await openGuestGroupFromAcme();

    const options = await guests.findAllByRole('menuitem', { name: /Cedar/ });
    expect(options).toHaveLength(2);
    for (const { workspaceAlias: alias } of SAME_NAMED_GUEST_FILES) {
      expectGuestDestination(optionForWorkspace(options, alias), alias);
    }
  });

  test.each(SAME_NAMED_GUEST_FILES)(
    'the switcher button identifies the selected guest workspace for $title',
    async ({ workspaceAlias: alias, title, url }) => {
      const home = `/${alias}`;
      const shell = renderCloudWebAt(home, memberOfAcmeSharedWith(SAME_NAMED_GUEST_FILES));
      await shell.shownAt(home);
      const cards = within(await screen.findByRole('region', { name: 'Shared pages' }));
      expect(await cards.findByRole('link', { name: title })).toHaveAttribute(
        'href',
        new URL(url).pathname,
      );

      const trigger = await screen.findByRole('button', { name: /Switch workspace/ });
      expectGuestDestination(trigger, alias);
    },
  );

  test('the selected workspace visibly identifies the guest role', async () => {
    const home = `/${CEDAR_EAST.workspaceAlias}`;
    const shell = renderCloudWebAt(home, memberOfAcmeSharedWith(SAME_NAMED_GUEST_FILES));
    await shell.shownAt(home);
    const cards = within(await screen.findByRole('region', { name: 'Shared pages' }));
    await cards.findByRole('link', { name: CEDAR_EAST.title });

    const trigger = await screen.findByRole('button', {
      name: /Cedar.*as a guest.*Switch workspace/i,
    });
    expect(trigger.innerText).toMatch(/\bguest\b/i);
  });

  test('member aliases and mixed member and guest groups distinguish their destinations', async () => {
    renderCloudWebAt('/acme', {
      ...memberOfAcmeSharedWith([CEDAR_EAST]),
      workspaces: [
        ACME,
        { workspaceId: 'ws_cedar', alias: 'cedar', name: 'Cedar' },
        { workspaceId: 'ws_willow', alias: 'willow', name: 'Willow' },
        { workspaceId: 'ws_willow_other', alias: 'willow-2', name: 'Willow' },
      ],
    });
    const guests = await openGuestGroupFromAcme();
    const members = within(await screen.findByRole('group', { name: 'Your workspaces' }));

    const willows = await members.findAllByRole('menuitem', { name: /Willow/ });
    expect(willows).toHaveLength(2);
    for (const alias of ['willow', 'willow-2']) {
      const option = optionForWorkspace(willows, alias);
      const identifier = new RegExp(`\\s${alias}(?:\\s|$)`);
      expect.soft(option.innerText, `Visible label for /${alias}`).toMatch(identifier);
      expect.soft(option, `Accessible name for /${alias}`).toHaveAccessibleName(identifier);
    }

    expect(await members.findByRole('menuitem', { name: /Cedar/ })).not.toHaveAccessibleName(
      /Guest/,
    );
    const guest = await guests.findByRole('menuitem', { name: /Cedar.*Guest/i });
    expect(guest.innerText).toMatch(/Guest/i);
    expect.soft(guest.innerText).not.toContain(CEDAR_EAST.workspaceAlias);
    expect.soft(guest).not.toHaveAccessibleName(/cedar-2/);
  });
});

describe('reading Shared with you', () => {
  test('a member who returns to Home sees the pages an earlier read could not load', async () => {
    let stopFailing: (() => void) | undefined;
    const shell = renderCloudWebAt(
      '/acme',
      memberOfAcmeSharedWith([{ ...sharedFile('Outline', ACME), workspaceStanding: 'member' }]),
      undefined,
      (fake) => {
        stopFailing = fake.failEvery('me.sharedDocuments.list', { status: 403 });
      },
    );
    await shell.shownAt('/acme');
    await expect
      .poll(
        () =>
          queryClient
            .getQueryCache()
            .findAll({ predicate: ({ queryKey }) => queryKey.includes('shared-files') })
            .at(0)?.state.status,
      )
      .toBe('error');
    await act(() => shell.router.navigate({ href: '/~/account/profile' }));
    await shell.shownAt('/~/account/profile');
    assert(stopFailing, 'the shared pages read is failing');
    stopFailing();

    await act(() => shell.router.navigate({ href: '/acme' }));

    await shell.shownAt('/acme');
    const shared = await screen.findByRole('region', { name: 'Shared with you' });
    expect(within(shared).getByRole('link', { name: 'Outline' })).toBeVisible();
  });

  test('a reread reads every page again and shows a file shared on a later page', async () => {
    const shell = renderCloudWebAt('/review-crew', {
      ...memberOfAcmeSharedWith([sharedFile('pricing-faq')], [sharedFile('welcome-guide')]),
    });
    await shell.shownAt('/review-crew');
    const cards = within(await screen.findByRole('region', { name: 'Shared pages' }));
    await waitFor(() => expect(cards.getByRole('link', { name: 'welcome-guide' })).toBeTruthy());
    shell.fake.sharedFilePages = [
      [sharedFile('pricing-faq')],
      [sharedFile('welcome-guide'), sharedFile('partner-onboarding')],
    ];

    await queryClient.refetchQueries({
      predicate: ({ queryKey }) => queryKey.includes('shared-files'),
    });

    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Shared pages' })).getByRole('link', {
          name: 'partner-onboarding',
        }),
      ).toBeTruthy(),
    );
  });
});

describe('a guest in settings', () => {
  test('a workspace settings address shows that page refused, and no other workspace page is offered', async () => {
    const shell = renderCloudWebAt(
      '/review-crew/~/settings/storage',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew/~/settings/storage');

    await screen.findByText("You don't have access to this page");
    expect(
      screen.getByText(
        (_, element) =>
          element?.textContent ===
          'To see this page, ask an owner or admin of Review Crew to add you as a member.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Home' }).getAttribute('href')).toBe(
      '/review-crew',
    );
    const workspacePages = within(await screen.findByRole('list', { name: 'Workspace' }));
    expect(workspacePages.getByRole('link', { name: 'Storage' })).toBeTruthy();
    expect(workspacePages.queryByRole('link', { name: 'Brains' })).toBeNull();
  });

  test('Settings from the account menu offers the user pages and no workspace page', async () => {
    const shell = renderCloudWebAt(
      '/review-crew',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew');
    await screen.findByText(
      (_, element) => element?.textContent === "You're a guest in Review Crew.",
      { selector: 'p' },
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Account menu for Sam' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    await shell.shownAt('/~/account/profile');

    await screen.findByRole('link', { name: 'Appearance and editing' });
    expect(screen.queryByRole('link', { name: 'Brains' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Storage' })).toBeNull();
  });

  test("a brain's old settings address opens no brain settings for a guest who cannot open the brain", async () => {
    const shell = renderCloudWebAt(
      '/review-crew/handbook/~/settings/general',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
    );
    await shell.shownAt('/review-crew/handbook/');

    expect(shell.router.state.location.searchStr).toBe('?settings=general');
    expect(await screen.findByText("This brain isn't available")).toBeVisible();
    await expect.element(page.getByRole('dialog', { name: 'General' })).not.toBeInTheDocument();
  });

  test('a workspace settings address offers a retry when the files shared with them could not be read', async () => {
    const shell = renderCloudWebAt(
      '/review-crew/~/settings/storage',
      memberOfAcmeSharedWith([sharedFile('pricing-faq')]),
      undefined,
      (fake) => fake.failNext('me.sharedDocuments.list', { status: 403 }),
    );
    await shell.shownAt('/review-crew/~/settings/storage');

    await screen.findByRole('heading', { name: "Couldn't load shared brains and pages." });
    expect(
      within(screen.getByRole('main')).getByRole('button', { name: 'Report a bug' }),
    ).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText("You don't have access to this page");
  });
});
