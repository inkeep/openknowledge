import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page as browser, userEvent } from 'vitest/browser';
import { WindowReportHost } from '@/components/WindowReportHost';
import { getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import {
  readLastOpenBrains,
  readLastWorkspace,
  rememberLastOpenBrain,
  rememberLastWorkspace,
} from '@/lib/last-open-brain';
import { resetPageAccountForTests } from '@/lib/page-account';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import {
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { structuredConsoleLines } from '@/test-utils/structured-console.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { closeShellRouter } from './close-shell-router.test-helper';
import { findOpenedBrain } from './opened-brain.test-helper';
import { createShellRouter, type ShellRouter } from './router';
import { NORTHWIND_SHARED_FILE } from './workspace-join.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const HANDBOOK = {
  brainId: 'b0000012-0000-4000-8000-000000000000',
  workspaceId: DOCS.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const GUIDES = {
  brainId: 'b0000011-0000-4000-8000-000000000000',
  workspaceId: DOCS.workspaceId,
  name: 'Guides',
  alias: 'guides',
};
const ROADMAP = {
  brainId: 'b0000025-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};

let installed: SettingsApiFake | undefined;
let openRouter: ShellRouter | undefined;

beforeEach(() => {
  installNotificationsApi();
});

function closePage(): void {
  cleanup();
  if (openRouter !== undefined) closeShellRouter(openRouter);
  openRouter = undefined;
  switchBrainScope({ brainPath: null });
}

afterEach(() => {
  closePage();
  onlineManager.setOnline(true);
  forgetCloudReporter();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

function arriveAtTheBareAddress(path = '/') {
  const router = createShellRouter({
    clients: clients(),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  openRouter = router;
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <WindowReportHost>
        <RouterProvider router={router} />
      </WindowReportHost>
    </QueryClientProvider>,
  );
  return router;
}

function rememberOpening(workspaceId: string, brainId: string) {
  rememberLastOpenBrain({ accountId: SETTINGS_API_ACCOUNT.id, workspaceId }, brainId);
}

function shownPage(): HTMLElement {
  const page = document.querySelector<HTMLElement>('[data-slot="shell-page"]');
  if (page === null) throw new Error('no page is shown');
  return page;
}

async function landsAt(router: ReturnType<typeof arriveAtTheBareAddress>, href: string) {
  await waitFor(() => expect(router.state.location.href).toBe(href));
}

describe('the bare address for a signed-in member', () => {
  test('lands on the workspace and the brain last visited in this browser, asks for it by its address and opens it', async () => {
    const openedLaterElsewhere = { lastOpenedAt: '2100-01-01T00:00:00.000Z' };
    const fake = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [
        { ...GUIDES, ...openedLaterElsewhere },
        HANDBOOK,
        { ...ROADMAP, ...openedLaterElsewhere },
      ],
    });
    installed = fake;
    arriveAtTheBareAddress('/docs/handbook/');
    expect(await findOpenedBrain(HANDBOOK)).toBeTruthy();
    await waitFor(() =>
      expect(
        readLastOpenBrains({
          accountId: SETTINGS_API_ACCOUNT.id,
          workspaceId: DOCS.workspaceId,
        }).browser,
        'the visit is remembered',
      ).toBe(HANDBOOK.brainId),
    );
    closePage();
    queryClient.clear();
    fake.requests.length = 0;
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs/handbook/');
    expect(await findOpenedBrain(HANDBOOK)).toBeTruthy();
    expect(
      fake.requests.some(
        ({ operation, params }) => operation === 'brains.get' && params.brainId === HANDBOOK.alias,
      ),
    ).toBe(true);
  });

  test('lands on the brain opened last in this browser, although another tab had gone to another workspace in between', async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [GUIDES, HANDBOOK, ROADMAP],
    });
    const lastOpenedInDocs = () =>
      readLastOpenBrains({
        accountId: SETTINGS_API_ACCOUNT.id,
        workspaceId: DOCS.workspaceId,
      }).browser;
    const first = arriveAtTheBareAddress('/docs/handbook/');
    expect(await findOpenedBrain(HANDBOOK)).toBeTruthy();
    await waitFor(() => expect(lastOpenedInDocs()).toBe(HANDBOOK.brainId));
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ACME.workspaceId);

    await first.navigate({
      to: '/$workspace/$brain/',
      params: { workspace: DOCS.alias, brain: GUIDES.alias },
    });
    expect(await findOpenedBrain(GUIDES)).toBeTruthy();
    await waitFor(() => expect(lastOpenedInDocs()).toBe(GUIDES.brainId));
    closePage();
    queryClient.clear();

    const next = arriveAtTheBareAddress();
    await landsAt(next, '/docs/guides/');
  });

  test('passes over a remembered workspace they are no longer in, to where they last opened a brain, and opens it', async () => {
    installed = installSettingsApi({
      workspaces: [DOCS, ACME],
      brains: [HANDBOOK, { ...ROADMAP, lastOpenedAt: '2026-10-20T09:00:00.000Z' }],
    });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, 'ws_left');
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/acme/roadmap/');
    expect(await findOpenedBrain(ROADMAP)).toBeTruthy();
  });

  test("lands on the workspace's Home when the brain they last opened there is gone", async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS], brains: [GUIDES] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    rememberOpening(DOCS.workspaceId, HANDBOOK.brainId);
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs');
  });

  test("lands on the workspace's Home when the brain they last opened there is not ready", async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [
        { ...HANDBOOK, status: 'pending', lastOpenedAt: '2026-10-20T09:00:00.000Z' },
        GUIDES,
      ],
    });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    rememberOpening(DOCS.workspaceId, HANDBOOK.brainId);
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs');
  });

  test("with one workspace whose brain list can't be read, lands on its Home", async () => {
    installed = installSettingsApi({ workspaces: [DOCS], brains: [HANDBOOK] });
    installed.failNext('brains.list', { status: 500 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs');
    expect(
      installed.requests.find((request) => request.operation === 'brains.list')?.params.workspaceId,
    ).toBe(DOCS.workspaceId);
  });

  test('ignores anything in the query and lands by the same rule', async () => {
    installed = installSettingsApi({ workspaces: [ACME, DOCS] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, DOCS.workspaceId);
    const router = arriveAtTheBareAddress(`/?workspace=${ACME.workspaceId}`);
    await landsAt(router, '/docs');
  });

  test("with no record, asks each workspace once for its most recently opened brain, reads only the landed workspace's whole list, and opens the brain last opened", async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [HANDBOOK, { ...ROADMAP, lastOpenedAt: '2026-10-20T09:00:00.000Z' }],
    });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/acme/roadmap/');
    const listed = installed.requests.filter((request) => request.operation === 'brains.list');
    const ranked = listed.filter((request) => request.params.sortBy === 'lastOpenedAt');
    expect(ranked.map((request) => request.params.workspaceId).sort()).toEqual(
      [ACME.workspaceId, DOCS.workspaceId].sort(),
    );
    expect(
      listed
        .filter((request) => request.params.sortBy === undefined)
        .every((request) => request.params.workspaceId === ACME.workspaceId),
    ).toBe(true);
    expect(await findOpenedBrain(ROADMAP)).toBeTruthy();
  });

  test('shows an outline of the frame, and no page, while it decides', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    const held = installed.hold('workspaces.list');
    const router = arriveAtTheBareAddress();
    await held.reached;
    await waitFor(() =>
      expect(document.querySelector('[data-slot="shell-frame-outline"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-slot="shell-page"]')).toBeNull();
    expect(screen.getByText('Loading').closest('[aria-hidden="true"]')).toBeNull();
    held.release();
    await landsAt(router, '/acme');
  });
});

describe('the bare address for someone with nowhere in the app yet', () => {
  test('shows the workspace list when every workspace needs a newer app', async () => {
    installed = installSettingsApi({ workspaces: [] });
    installed.replaceEveryAnswer('workspaces.list', {
      items: [{ kind: 'enterprise', id: 'ws_lab', alias: 'lab', name: 'Design lab' }],
      nextCursor: null,
    });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/~/account/workspaces');
    expect(await screen.findByText('Design lab')).toBeVisible();
    expect(screen.getByText('Reload the page to open this workspace.')).toBeVisible();
  });

  test('sends an account with no workspace to setup', async () => {
    installed = installSettingsApi({ workspaces: [] });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/setup');
  });
});

describe('the bare address without a membership', () => {
  const shared = {
    ...HANDBOOK,
    guestWorkspace: DOCS,
    role: 'editor' as const,
    lastOpenedAt: '2026-10-20T09:00:00.000Z',
  };

  test('opens the last shared brain even when shared pages cannot load', async () => {
    installed = installSettingsApi({ workspaces: [], brains: [shared] });
    installed.failNext('me.sharedDocuments.list', { status: 403 });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/docs/handbook/');
    expect(await findOpenedBrain(HANDBOOK)).toBeTruthy();
  });

  test('opens Guest Home with only a shared page', async () => {
    installed = installSettingsApi({
      workspaces: [],
      brains: [],
      sharedFilePages: [[NORTHWIND_SHARED_FILE]],
    });
    const router = arriveAtTheBareAddress();
    await landsAt(router, '/northwind');
    await screen.findByRole('link', { name: 'Roadmap' });
  });

  test('offers a retry instead of setup when shares cannot be read', async () => {
    installed = installSettingsApi({
      workspaces: [],
      brains: [{ ...shared, lastOpenedAt: undefined }],
    });
    installed.failNext('brains.discover', { status: 403 });
    installed.failNext('me.sharedDocuments.list', { status: 403 });
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Brains couldn't be loaded." });
    await userEvent.click(within(shownPage()).getByRole('button', { name: 'Try again' }));
    await landsAt(router, '/docs');
  });
});

describe('the bare address when it cannot decide', () => {
  test('keeps the error in place while it asks less and less often, and opens Home once Cloud answers', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const fake = installSettingsApi({ workspaces: [ACME], brains: [] });
    installed = fake;
    const recover = fake.failEvery('workspaces.list', { status: 503 });
    const reads = () => fake.requests.filter(({ operation }) => operation === 'workspaces.list');
    const router = arriveAtTheBareAddress();
    const heading = browser.getByRole('heading', { name: "Your workspaces couldn't be loaded." });
    await expect.element(heading).toBeVisible();
    const message = heading.element();
    const passSeconds = async (count: number) => {
      for (let second = 0; second < count; second++)
        await act(() => vi.advanceTimersByTimeAsync(1_000));
    };
    await passSeconds(60);
    expect(heading.element()).toBe(message);
    expect(reads().length).toBeGreaterThan(4);
    expect(reads().length).toBeLessThan(9);
    recover();
    await passSeconds(46);
    await expect
      .element(browser.getByRole('main').getByRole('button', { name: /New brain/ }))
      .toBeVisible();
    expect(router.state.location.href).toBe('/acme');
  });

  test('a failed workspaces read shows the failure page, and Try again lands', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { status: 403 });
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    const page = shownPage();
    expect(within(page).queryByRole('button', { name: 'Copy details' })).toBeNull();
    expect(within(page).getByRole('button', { name: 'Report a bug' })).toBeDefined();
    expect(page.textContent).not.toContain(ACME.name);
    await userEvent.click(within(page).getByRole('button', { name: 'Try again' }));
    await landsAt(router, '/acme');
  });

  test('offline, it says it will load on reconnect, then lands by itself when the connection returns', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { answer: 'none', applied: false });
    onlineManager.setOnline(false);
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
    const alert = within(shownPage()).getByRole('alert');
    expect(alert.textContent).toContain(
      'Not available offline. This will load when you reconnect.',
    );
    expect(within(alert).queryByRole('button')).toBeNull();
    expect(within(shownPage()).getByRole('button', { name: 'Try again' })).toBeDefined();
    onlineManager.setOnline(true);
    await landsAt(router, '/acme');
  });

  const accountUnread = {
    unread: 'the account',
    from: '/',
    read: 'me.get',
    heading: "Your account couldn't be loaded.",
  } as const;
  const brainShown = () => expect(getShownBrain()?.kind).toBe('cloud');
  test.each([
    {
      ...accountUnread,
      landing: 'on the workspace Home',
      brains: [],
      href: '/acme',
      shown: () =>
        within(screen.getByRole('main', { hidden: true })).getByRole('button', {
          name: /New brain/,
          hidden: true,
        }),
    },
    {
      ...accountUnread,
      landing: 'in the last-open brain',
      brains: [ROADMAP],
      href: '/acme/roadmap/',
      shown: brainShown,
    },
    {
      unread: 'a brain',
      landing: 'once that brain opens',
      from: '/acme/roadmap/',
      read: 'brains.get',
      heading: "Couldn't open this brain",
      brains: [ROADMAP],
      href: '/acme/roadmap/',
      shown: brainShown,
    },
  ] as const)(
    'a report begun while $unread cannot load is still there $landing',
    async (scenario) => {
      resetPageAccountForTests();
      onTestFinished(resetPageAccountForTests);
      onTestFinished(enterCloudWebPage());
      installed = installSettingsApi({ workspaces: [ACME], brains: scenario.brains });
      rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ACME.workspaceId);
      rememberOpening(ACME.workspaceId, ROADMAP.brainId);
      installed.failNext(scenario.read, { answer: 'none', applied: false });
      onlineManager.setOnline(false);
      const router = arriveAtTheBareAddress(scenario.from);
      await screen.findByRole('heading', { name: scenario.heading });
      await browser.getByRole('button', { name: 'Report a bug' }).click();
      const note = browser.getByRole('textbox', { name: /what happened/i });
      await note.fill('Written before it loaded');
      onlineManager.setOnline(true);
      await landsAt(router, scenario.href);
      await waitFor(() => {
        scenario.shown();
      });
      await expect.element(note).toHaveValue('Written before it loaded');
    },
  );

  test('a brain list that cannot be reached shows the failure page, and Try again lands', async () => {
    installed = installSettingsApi({
      workspaces: [ACME, DOCS],
      brains: [HANDBOOK, { ...ROADMAP, lastOpenedAt: '2026-10-20T09:00:00.000Z' }],
    });
    for (let attempt = 0; attempt < 4; attempt += 1)
      installed.failNext('brains.list', { answer: 'none', applied: false });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const router = arriveAtTheBareAddress();
    await screen.findByRole('heading', { name: "Brains couldn't be loaded." }, { timeout: 10_000 });
    await userEvent.click(within(shownPage()).getByRole('button', { name: 'Try again' }));
    await landsAt(router, '/acme/roadmap/');
  });

  test('logs which read failed and why', async () => {
    installed = installSettingsApi({ workspaces: [ACME] });
    installed.failNext('workspaces.list', { status: 403 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      arriveAtTheBareAddress();
      await screen.findByRole('heading', { name: "Your workspaces couldn't be loaded." });
      await waitFor(() =>
        expect(structuredConsoleLines(warn)).toContainEqual(
          expect.objectContaining({ event: 'shell-read-failed', read: 'workspaces', status: 403 }),
        ),
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('an ended session goes to log-in and back to the bare address, leaving no account data', async () => {
    resetPageAccountForTests();
    onTestFinished(resetPageAccountForTests);
    installed = installSettingsApi({ account: null, workspaces: [ACME] });
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ACME.workspaceId);
    const navigations = recordDocumentNavigations();
    arriveAtTheBareAddress();
    await waitFor(() =>
      expect(navigations.urls()).toEqual([resolvedHref('/welcome?mode=login&next=%2F')]),
    );
    expect(readLastWorkspace(SETTINGS_API_ACCOUNT.id)).toBeNull();
  });
});
