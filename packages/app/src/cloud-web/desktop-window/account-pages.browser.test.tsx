import { CLOUD_RESPONSE_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { settleBannerToasts } from '@/components/header-banner-toast.test-helper';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { queryClient } from '@/lib/data/query-client';
import { resetPageAccountForTests } from '@/lib/page-account';
import { takeUpdateCheckRequest } from '@/lib/update-check-request';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { unreadableDeviceSettingsResponse } from '@/settings/root/device-settings-response.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { BRAIN_INVITATION } from '../workspace-join.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { terminalPaneAnswers } from './terminal-pane-answers.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

beforeEach(resetPageAccountForTests);

afterEach(() => {
  cleanup();
  queryClient.clear();
  takeUpdateCheckRequest();
  window.history.replaceState(null, '', '/');
});

function installUpdateCheck(): void {
  Object.defineProperty(window.okDesktop, 'onUpdateManualCheck', { value: () => () => {} });
}

test('a desktop account page lists its personal pages, and the Settings menu opens Profile', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/workspaces',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });
  await opened.shownAt('/~/account/workspaces');

  const pages = await screen.findByRole('list', { name: 'You' });
  expect(
    within(pages)
      .getAllByRole('link')
      .map((link) => link.textContent),
  ).toEqual(['Profile', 'Appearance and editing', 'Hotkeys', 'Workspaces']);
  await userEvent.click(screen.getByRole('button', { name: 'Account menu for Sam' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));

  await opened.shownAt('/~/account/profile');
  expect(await screen.findByRole('heading', { name: 'Profile', level: 1 })).toBeVisible();
});

test('the signed-in desktop redirects the Diagnostics page to Appearance and editing', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/diagnostics',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });

  await opened.shownAt('/~/account/appearance');
  expect(
    await screen.findByRole('heading', { name: 'Appearance and editing', level: 1 }),
  ).toBeVisible();
});

test('Agent connections is a This Mac page and Open returns to it after a refused change', async () => {
  const write = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/agent-connections',
    terminal: { ...terminalPaneAnswers(), cliInstalledMap: async () => ({ codex: true }) },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('device.settings.update', () => {
        started.resolve();
        return write.promise;
      });
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await opened.shownAt('/~/account/agent-connections');
  expect(await screen.findByRole('heading', { name: 'Agent connections', level: 1 })).toBeVisible();
  const pages = await screen.findByRole('list', { name: 'You' });
  expect(
    within(pages)
      .getAllByRole('link')
      .map((link) => link.textContent),
  ).toEqual(['Profile', 'Appearance and editing', 'Hotkeys', 'Workspaces']);
  const device = await screen.findByRole('list', { name: 'This Mac' });
  expect(within(device).getByRole('link', { name: 'Agent connections' })).toHaveAttribute(
    'aria-current',
    'page',
  );

  const toggle = page.getByRole('switch', { name: 'Codex Terminal' });
  try {
    await toggle.click();
    await started.promise;
    await userEvent.click(within(pages).getByRole('link', { name: 'Profile' }));
    await opened.shownAt('/~/account/profile');
    await expect.element(toggle).not.toBeInTheDocument();
  } finally {
    write.resolve(unreadableDeviceSettingsResponse('The device settings could not be changed.'));
  }
  const failure = page.getByRole('dialog', { name: 'Not saved', exact: true });
  const open = failure.getByRole('button', { name: 'Open', exact: true });
  await expect.element(open).toBeVisible();
  expect(open.element().querySelector('svg.lucide-chevron-right')).toHaveAttribute(
    'aria-hidden',
    'true',
  );
  await open.click();
  await opened.shownAt('/~/account/agent-connections');
  await expect.element(toggle).toBeChecked();
});

test('a Settings request reaches a device page while a desktop brain is opening', async () => {
  const address = '/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/';
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: address,
    answers: { open: () => new Promise(() => {}) },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });
  opened.bridge.sendTarget({ kind: 'settings', section: 'agent-connections' });
  await opened.shownAt('/~/account/agent-connections');
  expect(await screen.findByRole('heading', { name: 'Agent connections', level: 1 })).toBeVisible();
});

test.each([
  { signedIn: true, landing: '/~/account/profile' },
  { signedIn: false, landing: '/~/account/agent-connections' },
])(
  'bare Settings without a brain reaches an available destination (signed in: $signedIn)',
  async ({ signedIn, landing }) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'settings' },
      prepare: (endpoint) => {
        answerDesktopAccount(endpoint, () => signedIn);
        endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
      },
      beforeStart: () => {
        installUpdateCheck();
        Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
        const host = window.okDesktop?.cloud?.backgroundHost;
        if (!host) throw new Error('Desktop Settings requires a background host');
        Object.assign(host, { addresses: async () => null });
      },
    });
    await opened.shownAt(landing);
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: signedIn ? 'Profile' : 'Agent connections',
      }),
    ).toBeVisible();
  },
);

test.each([
  { signedIn: true, landing: '/~/account/profile', heading: 'Profile' },
  { signedIn: false, landing: '/~/account/agent-connections', heading: 'Agent connections' },
])(
  'bare Settings sent to a shown window lands on the first offered page (signed in: $signedIn)',
  async ({ signedIn, landing, heading }) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startAddress: '/this-device/',
      prepare: (endpoint) => {
        answerDesktopAccount(endpoint, () => signedIn);
        endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
      },
      beforeStart: () => {
        installUpdateCheck();
        Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: 'cloud' });
        const host = window.okDesktop?.cloud?.backgroundHost;
        if (!host) throw new Error('Desktop Settings requires a background host');
        Object.assign(host, { addresses: async () => null });
      },
    });
    await opened.shownAt('/this-device/');
    opened.bridge.sendTarget({ kind: 'settings' });
    await opened.shownAt(landing);
    expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeVisible();
  },
);

test('a desktop settings address for agent-connections opens the This Mac page, not the dialog', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'settings', section: 'agent-connections' },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
    beforeStart: installUpdateCheck,
  });

  await opened.shownAt('/~/account/agent-connections');
  expect(await screen.findByRole('heading', { name: 'Agent connections', level: 1 })).toBeVisible();
  expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
});

const ABOUT_WHILE_SYNC_IS_PAUSED = {
  productName: 'OpenKnowledge',
  version: '1.3.0',
  releasesUrl: 'https://example.test/releases',
  releaseNotesUrl: 'https://example.test/notes',
  updateChecks: 'available',
  syncPausedForUpdate: ['Product Roadmap'],
} as const;

const VIEW_UPDATE = { kind: 'settings', section: 'about', checkForUpdates: true } as const;

function openToViewUpdate(options: Partial<Parameters<typeof openDesktopWindow>[0]>) {
  return openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
    answers: {
      stateQuery: () => ({ schemaIncompatibility: null, about: ABOUT_WHILE_SYNC_IS_PAUSED }),
      checkNow: () => {},
    },
    ...options,
  });
}

const pausedSync = () => page.getByRole('group', { name: 'Sync paused for Product Roadmap' });

test.each([false, true])(
  'a window opened from the sync alert starts on About and checks for updates once (strict mode: %s)',
  async (strictMode) => {
    const opened = await openToViewUpdate({ startTarget: VIEW_UPDATE, strictMode });
    await opened.shownAt('/~/account/about');
    await expect.element(pausedSync()).toBeVisible();
    await expect.poll(() => opened.bridge.requests.checkNowReports).toEqual(['page']);
  },
);

test('the sync alert takes an open window to About and checks, and checks again when About is already open', async () => {
  const opened = await openToViewUpdate({ startAddress: '/~/account/hotkeys' });
  await opened.shownAt('/~/account/hotkeys');
  expect(opened.bridge.requests.checkNow).toBe(0);

  act(() => void opened.bridge.sendTarget(VIEW_UPDATE));
  await opened.shownAt('/~/account/about');
  await expect.element(pausedSync()).toBeVisible();
  await expect.poll(() => opened.bridge.requests.checkNowReports).toEqual(['page']);

  act(() => void opened.bridge.sendTarget(VIEW_UPDATE));
  await expect.poll(() => opened.bridge.requests.checkNowReports).toEqual(['page', 'page']);
});

test('opening About without the sync alert starts no check', async () => {
  const opened = await openToViewUpdate({ startTarget: { kind: 'settings', section: 'about' } });
  await opened.shownAt('/~/account/about');
  await expect.element(pausedSync()).toBeVisible();
  expect(opened.bridge.requests.checkNow).toBe(0);
});

test('About offers the required update once, and other pages keep its banner', async () => {
  onTestFinished(resetAppUpdateRequiredForTests);
  const opened = await openToViewUpdate({ startAddress: '/~/account/hotkeys' });
  await opened.shownAt('/~/account/hotkeys');
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '1.3.0' }));
  const banner = page.getByTestId('app-update-required-banner');
  await expect.element(banner).toBeVisible();

  act(() => void opened.bridge.sendTarget({ kind: 'settings', section: 'about' }));
  await expect.element(pausedSync().getByRole('button', { name: 'Update' })).toBeVisible();
  await expect.element(banner).not.toBeInTheDocument();

  act(() => void opened.bridge.sendTarget({ kind: 'settings', section: 'plugins' }));
  await opened.shownAt('/~/account/plugins');
  await expect.element(banner).toBeVisible();
});

test('a check asked in About keeps the required-update banner while no brain is paused', async () => {
  onTestFinished(resetAppUpdateRequiredForTests);
  onTestFinished(resetUpdateNoticesForTests);
  const opened = await openToViewUpdate({
    startTarget: { kind: 'settings', section: 'about' },
    answers: {
      stateQuery: () => ({
        schemaIncompatibility: null,
        about: { ...ABOUT_WHILE_SYNC_IS_PAUSED, syncPausedForUpdate: [] },
      }),
      checkNow: () => {},
    },
  });
  installUpdateNoticesBridge();
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '1.3.0' }));
  const banner = page.getByTestId('app-update-required-banner');
  await expect.element(banner).toBeVisible();
  await page.getByRole('button', { name: 'Check for updates' }).click();
  act(() => {
    opened.bridge.updateEvents.manualCheck({ phase: 'started' });
    opened.bridge.updateEvents.manualCheck({ phase: 'settled', outcome: { kind: 'none-newer' } });
  });
  await expect.element(page.getByText('No newer version was found.')).toBeVisible();
  await settleBannerToasts();
  expect(banner.query()?.textContent).toContain("This version can't save to the cloud anymore.");
});

test('About shows each step of the update once, from the check to the restart, and other pages keep its toast', async () => {
  onTestFinished(resetUpdateNoticesForTests);
  const opened = await openToViewUpdate({ startAddress: '/~/account/hotkeys' });
  await opened.shownAt('/~/account/hotkeys');
  installUpdateNoticesBridge();
  const checking = page.getByRole('dialog', { name: 'Checking for updates…' });
  const ready = page.getByRole('dialog', { name: 'Version 1.4.0 is ready' });
  act(() => opened.bridge.updateEvents.manualCheck({ phase: 'started' }));
  await expect.element(checking).toBeVisible();

  act(() => void opened.bridge.sendTarget({ kind: 'settings', section: 'about' }));
  await expect
    .element(pausedSync().getByRole('button', { name: 'Checking for updates' }))
    .toBeVisible();
  await expect.element(checking).not.toBeInTheDocument();
  act(() => {
    opened.bridge.updateEvents.manualCheck({ phase: 'settled' });
    opened.bridge.updateEvents.downloaded({ version: '1.4.0' });
  });
  await expect.element(pausedSync().getByRole('button', { name: 'Relaunch' })).toBeVisible();
  await expect.element(ready).not.toBeInTheDocument();

  act(() => void opened.bridge.sendTarget({ kind: 'settings', section: 'plugins' }));
  await opened.shownAt('/~/account/plugins');
  await expect.element(ready.getByRole('button', { name: 'Relaunch' })).toBeVisible();

  const gettingLatest = page.getByRole('dialog', { name: 'Getting the latest version…' });
  act(() => opened.bridge.updateEvents.fetchingLatest({ version: '1.4.0' }));
  await expect.element(gettingLatest).toBeVisible();
  act(() => void opened.bridge.sendTarget({ kind: 'settings', section: 'about' }));
  await expect.element(pausedSync().getByText('Getting the latest version…')).toBeVisible();
  await expect.element(gettingLatest).not.toBeInTheDocument();

  act(() => opened.bridge.updateEvents.downloadProgress({ version: '1.5.0', percent: 40 }));
  await expect.element(pausedSync().getByRole('progressbar')).toBeVisible();
  expect(page.getByRole('progressbar', { name: 'Download progress' }).elements()).toHaveLength(1);
  act(() => opened.bridge.updateEvents.relaunching({ version: '1.5.0' }));
  await expect.element(pausedSync().getByText(/^Relaunching to update…/)).toBeVisible();
  expect(page.getByText(/^Relaunching to update…/).elements()).toHaveLength(1);
});

test('with no brain paused, the Updates row offers Restart and leaves its progress to the toast', async () => {
  onTestFinished(resetUpdateNoticesForTests);
  const opened = await openToViewUpdate({
    startTarget: VIEW_UPDATE,
    answers: {
      stateQuery: () => ({
        schemaIncompatibility: null,
        about: { ...ABOUT_WHILE_SYNC_IS_PAUSED, syncPausedForUpdate: [] },
      }),
      checkNow: () => {},
    },
  });
  await opened.shownAt('/~/account/about');
  installUpdateNoticesBridge();
  await expect.poll(() => opened.bridge.requests.checkNowReports).toEqual(['page']);
  act(() => opened.bridge.updateEvents.downloaded({ version: '1.4.0' }));
  await expect
    .element(page.getByRole('main').getByText('v1.4.0 is ready to install'))
    .toBeVisible();

  act(() => opened.bridge.updateEvents.fetchingLatest({ version: '1.4.0' }));
  const progress = page.getByText('Getting the latest version…');
  await expect.element(progress).toBeVisible();
  expect(progress.elements()).toHaveLength(1);
  expect(
    page.getByRole('main').getByRole('button', { name: 'Restart to update' }).elements(),
  ).toHaveLength(0);
});

test('a desktop window on /~/account/profile goes Home when its account leaves', async () => {
  let signedIn = true;
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/profile',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => signedIn);
      endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
    },
  });
  await opened.shownAt('/~/account/profile');
  await screen.findByRole('heading', { name: 'Profile', level: 1 });

  await act(async () => {
    signedIn = false;
    opened.endpoint.sendEvent('account');
  });

  await opened.shownAt('/this-device/');
  expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible();
});

test('setting up a workspace opens the review of a brain invitation in the browser', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/setup',
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.invitations.list', ({ url }) => ({
        items: [BRAIN_INVITATION].filter(
          ({ kind }) => kind === new URL(url).searchParams.get('kind'),
        ),
        nextCursor: null,
      }));
      endpoint.answerCloud('me.settings.get', () => ({ settings: {}, savedThemesInUse: [] }));
    },
  });

  await page.getByRole('link', { name: 'Review' }).click();

  expect(opened.bridge.requests.openExternal).toEqual([
    `${DESKTOP_CLOUD_SERVER}/invitations/${BRAIN_INVITATION.id}`,
  ]);
});

test('setting up a workspace, a page with no sidebar, offers a downloaded update, then stops for it once Cloud refuses the workspace because the app is too old', async () => {
  onTestFinished(resetUpdateNoticesForTests);
  onTestFinished(resetAppUpdateRequiredForTests);
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/setup',
    beforeStart: () => installClientFetchWrapper(),
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerCloud('workspaces.list', () =>
        Response.json({ items: [{ id: 'ws_acme', alias: 'acme' }], nextCursor: null }),
      );
      endpoint.answerCloud('workspaces.create', () => {
        const refusal = publicApiError(409, 'CONFLICT', 'Update OpenKnowledge.', {
          reason: 'client-outdated',
          minAppVersion: '1.4.0',
          appVersion: '1.3.0',
        });
        refusal.headers.set(CLOUD_RESPONSE_HEADER.minAppVersion, '1.4.0');
        return refusal;
      });
      endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.settings.get', () => ({ settings: {}, savedThemesInUse: [] }));
    },
  });
  await opened.shownAt('/setup');
  await screen.findByTestId('setup-account');
  installUpdateNoticesBridge();
  const ready = page.getByRole('dialog', { name: 'Version 1.4.0 is ready' });
  act(() => opened.bridge.updateEvents.downloaded({ version: '1.4.0' }));
  await expect.element(ready.getByRole('button', { name: 'Relaunch' })).toBeVisible();

  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect
    .element(
      page.getByTestId('app-update-required-banner').getByRole('button', { name: 'Relaunch' }),
    )
    .toBeVisible();
  await expect.element(ready).not.toBeInTheDocument();
});
