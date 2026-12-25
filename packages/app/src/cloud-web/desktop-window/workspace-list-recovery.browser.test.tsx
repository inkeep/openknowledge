import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { onlineManager } from '@tanstack/react-query';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import type { KnownWorkspace } from '@/lib/data/settings-reads';
import type { OkAboutInfo, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { cleanupCloudWeb, renderCloudWebAt } from '../cloud-web-shell.test-helper';
import { localBrain } from '../this-mac-home.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { answerDesktopAccount, openDesktopWindow } from './desktop-window.test-helper';

const WORKSPACE = {
  id: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  description: '',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  role: 'owner',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
} satisfies Omit<KnownWorkspace, 'capabilities'>;

const READABLE_WORKSPACE: KnownWorkspace = {
  ...WORKSPACE,
  capabilities: {
    ...workspaceCapabilities(
      workspaceCapabilityInputs({
        permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
      }),
    ).capabilities,
    leave: { allowed: false, reasons: ['last_owner'] },
  },
};

const LEGACY_CAPABILITIES = {
  canInviteMembers: true,
  canCreateBrains: true,
  canManageBilling: false,
  canUpdate: true,
  canDelete: true,
  canManageMembers: true,
};

const UPDATE_DESKTOP = /update\b[^.]*\bOpenKnowledge\b/i;
const LOCAL_BRAIN = localBrain('987c44a2-939c-4a95-a5b2-cdc241e32200', 'Field notes');
const LOCAL_BRAIN_PATH = `/this-device/${LOCAL_BRAIN.id}/`;
const CREATED_WORKSPACE_PATH = '/~/workspaces/ws_created';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  resetUpdateNoticesForTests();
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  localStorage.clear();
});

function legacyWorkspaceList() {
  return Response.json({
    items: [
      {
        ...WORKSPACE,
        ...LEGACY_CAPABILITIES,
        capabilities: LEGACY_CAPABILITIES,
        capabilityReasons: { canManageBilling: ['billing_not_configured'] },
      },
    ],
    nextCursor: null,
  });
}

function readableWorkspaceList() {
  return Response.json({ items: [READABLE_WORKSPACE], nextCursor: null });
}

function noWorkspaces() {
  return Response.json({ items: [], nextCursor: null });
}

function refusedWorkspaceList() {
  const { body, headers, status } = publicApiErrorEnvelope('FORBIDDEN', 'Workspace list refused');
  return new Response(body, { headers, status });
}

const ABOUT = {
  productName: 'OpenKnowledge',
  version: '9.9.8',
  releaseNotesUrl: 'https://example.test/notes',
  updateChecks: 'available',
  syncPausedForUpdate: [],
} satisfies OkAboutInfo;

function openSignedInDesktop(
  startAddress: string,
  workspaceList: () => Response,
  {
    about = () => ABOUT,
    updateEligibility = 'vendor',
    unreadable,
  }: {
    readonly about?: () => OkAboutInfo;
    readonly updateEligibility?: OkDesktopBridge['config']['updateEligibility'];
    readonly unreadable?: 'me.get' | 'brains.list';
  } = {},
) {
  const brainServer = { WebSocket: brainDocumentSocket('A note in this local brain.') };
  serveBrainToThePage(brainServer);
  return openDesktopWindow({
    windowKind: 'main',
    startAddress,
    members: { platform: 'linux', cliCommandName: 'openknowledge-cloud' },
    beforeStart: () => {
      const bridge = window.okDesktop;
      if (bridge === undefined) throw new Error('The bridge stand-in installed no bridge.');
      Object.assign(bridge.config, { updateEligibility });
      installUpdateNoticesBridge();
    },
    answers: {
      stateQuery: () => ({ channel: 'cloud', schemaIncompatibility: null, about: about() }),
      checkNow: () => {},
      openExternal: async () => {},
      relaunchNow: () => new Promise(() => {}),
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brainServer);
      answerDesktopAccount(endpoint, () => true);
      endpoint.answerLocal('brains.list', () => ({ items: [LOCAL_BRAIN], nextCursor: null }));
      endpoint.answerCloud('workspaces.list', workspaceList);
      endpoint.answerCloud('workspaces.get', () => READABLE_WORKSPACE);
      endpoint.answerCloud('workspaces.brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
      if (unreadable !== undefined) endpoint.answerCloud(unreadable, () => Response.json({}));
    },
  });
}

async function openWorkspaceSwitcher() {
  await page.getByRole('button', { name: 'This computer. Switch workspace' }).click();
  const menu = page.getByRole('menu', { name: 'Switch workspace' });
  await expect.element(menu).toBeVisible();
  return menu;
}

function localBrainFiles() {
  return page.getByRole('navigation', { name: 'File sidebar' });
}

function workspaceListFailurePage() {
  return page.getByRole('main').filter({
    has: page
      .getByRole('alert')
      .getByRole('heading', { name: "Your workspaces couldn't be loaded." }),
  });
}

async function createdWorkspaceArrivalAfterListRead(failedWorkspaceList: () => Response) {
  let workspaceList = readableWorkspaceList;
  const opened = await openSignedInDesktop(`${CREATED_WORKSPACE_PATH}?arrival=created`, () =>
    workspaceList(),
  );
  await opened.shownAt(CREATED_WORKSPACE_PATH);
  await expect
    .element(
      page
        .getByRole('main')
        .getByRole('heading', { name: 'Your workspace access is being applied' }),
    )
    .toBeVisible();

  workspaceList = failedWorkspaceList;
  await queryClient.refetchQueries({
    queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).workspaces(),
  });
  const arrival = page
    .getByRole('main')
    .filter({ has: page.getByRole('heading', { name: "Your workspaces couldn't be loaded." }) });
  await expect
    .element(
      arrival.getByText("Your workspace was created, but your workspace list couldn't be loaded.", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(arrival.getByRole('button', { name: 'Try again' })).toBeVisible();
  return arrival;
}

async function expectUpdateBeforeTryAgain(
  surface: Locator,
  role: 'button' | 'menuitem' = 'button',
) {
  const update = surface.getByRole(role, { name: 'Update', exact: true });
  const tryAgain = surface.getByRole(role, { name: 'Try again' });
  await expect.element(update).toBeVisible();
  await expect.element(tryAgain).toBeVisible();
  expect(update.element().compareDocumentPosition(tryAgain.element())).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

function workspaceListToast() {
  return page.getByRole('dialog', { name: "Couldn't load workspaces.", exact: true });
}

async function shownWorkspaceListToast(): Promise<string> {
  const notice = workspaceListToast();
  await expect.element(notice.getByRole('button', { name: 'Try again' })).toBeVisible();
  return notice.element().textContent ?? '';
}

function expectFailureAndGuidanceShownApart() {
  expect(shownNotices()).toContainEqual(
    expect.objectContaining({
      title: "Couldn't load workspaces.",
      description: expect.stringMatching(UPDATE_DESKTOP),
    }),
  );
}

test('the desktop doorway explains how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop('/', legacyWorkspaceList);
  const failure = workspaceListFailurePage();

  await expectUpdateBeforeTryAgain(failure);
  await expect.element(failure.getByRole('link', { name: 'Go to Home' })).toBeVisible();
  expect(
    opened.endpoint.requests.some(
      ({ method, url }) => method === 'GET' && url.pathname.endsWith('/v1/workspaces'),
    ),
  ).toBe(true);
  expect(failure.element().textContent).toMatch(UPDATE_DESKTOP);
  await expect.element(failure.getByText(UPDATE_DESKTOP)).toBeVisible();
});

test.for([
  { read: 'account', unreadable: 'me.get', title: "Your account couldn't be loaded." },
  { read: 'shared brains', unreadable: 'brains.list', title: "Brains couldn't be loaded." },
] as const)(
  'the desktop doorway explains how to recover from an unreadable answer about the $read',
  async ({ unreadable, title }) => {
    await openSignedInDesktop('/', noWorkspaces, { unreadable });
    const failure = page
      .getByRole('main')
      .filter({ has: page.getByRole('alert').getByRole('heading', { name: title }) });

    await expectUpdateBeforeTryAgain(failure);
    await expect.element(failure.getByText(UPDATE_DESKTOP)).toBeVisible();
  },
);

test('the desktop doorway retries an ordinary workspace list failure', async () => {
  let workspaceList = refusedWorkspaceList;
  const opened = await openSignedInDesktop('/', () => workspaceList());
  const failure = workspaceListFailurePage();
  const retry = failure.getByRole('button', { name: 'Try again' });

  await expect
    .element(failure.getByRole('heading', { name: "Your workspaces couldn't be loaded." }))
    .toBeVisible();
  await expect.element(failure.getByRole('link', { name: 'Go to Home' })).toBeVisible();
  expect(failure.element().textContent).not.toMatch(UPDATE_DESKTOP);

  workspaceList = readableWorkspaceList;
  await retry.click();
  await opened.shownAt('/acme');
});

test('the desktop workspace switcher explains how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop(LOCAL_BRAIN_PATH, legacyWorkspaceList);
  await opened.shownAt(LOCAL_BRAIN_PATH);
  await expect
    .element(localBrainFiles().getByRole('button', { name: LOCAL_BRAIN.name }))
    .toBeVisible();
  const menu = await openWorkspaceSwitcher();

  await expectUpdateBeforeTryAgain(menu, 'menuitem');
  await expect.element(menu.getByRole('menuitem', { name: /This computer/ })).toBeVisible();
  expect(menu.element().textContent).toMatch(UPDATE_DESKTOP);
  await expect.element(menu.getByText(UPDATE_DESKTOP)).toBeVisible();
  expect(menu.getByText(UPDATE_DESKTOP).element().textContent).not.toContain(
    "Couldn't load workspaces.",
  );
  await menu.getByRole('menuitem', { name: 'Update', exact: true }).click();
  expect(opened.bridge.requests.checkNowReports).toEqual(['page']);
});

test('the desktop workspace switcher can retry an ordinary error and open a readable workspace', async () => {
  let workspaceList = refusedWorkspaceList;
  const opened = await openSignedInDesktop(LOCAL_BRAIN_PATH, () => workspaceList());
  await opened.shownAt(LOCAL_BRAIN_PATH);
  const menu = await openWorkspaceSwitcher();

  await expect.element(menu.getByText("Couldn't load workspaces.")).toBeVisible();
  expect(menu.element().textContent).not.toMatch(UPDATE_DESKTOP);
  await menu.getByRole('menuitem', { name: /This computer/ }).click();
  await expect.element(menu).not.toBeInTheDocument();
  await opened.shownAt(LOCAL_BRAIN_PATH);
  await expect
    .element(localBrainFiles().getByRole('button', { name: LOCAL_BRAIN.name }))
    .toBeVisible();
  await expect.element(localBrainFiles().getByRole('treeitem', { name: 'note.md' })).toBeVisible();

  const reopened = await openWorkspaceSwitcher();
  const retry = reopened.getByRole('menuitem', { name: 'Try again' });
  await expect.element(retry).toBeVisible();
  workspaceList = readableWorkspaceList;
  await retry.click();
  const workspace = reopened.getByRole('menuitem', { name: /\bAcme$/ });
  await expect.element(workspace).toBeVisible();
  await workspace.click();
  await opened.shownAt('/acme');
});

test('the desktop doorway can retry after a gateway returns a page instead of the workspace list', async () => {
  let workspaceList = () =>
    new Response('<html>Temporarily unavailable</html>', {
      headers: { 'content-type': 'text/html' },
    });
  const opened = await openSignedInDesktop('/', () => workspaceList());
  const failure = workspaceListFailurePage();

  await expect
    .element(failure.getByRole('heading', { name: "Your workspaces couldn't be loaded." }))
    .toBeVisible();
  expect(failure.element().textContent).not.toMatch(UPDATE_DESKTOP);
  workspaceList = readableWorkspaceList;
  await failure.getByRole('button', { name: 'Try again' }).click();
  await opened.shownAt('/acme');
});

test('the web doorway can retry an unreadable workspace list without a desktop update', async () => {
  onTestFinished(cleanupCloudWeb);
  const unreadable: unknown = await legacyWorkspaceList().json();
  const { id: workspaceId, ...listed } = WORKSPACE;
  const opened = renderCloudWebAt(
    '/',
    { workspaces: [{ ...listed, workspaceId, plan: { ...listed.plan, trial: listed.trial } }] },
    undefined,
    (api) => {
      api.replaceEveryAnswer('workspaces.list', unreadable);
    },
  );
  const failure = workspaceListFailurePage();

  await expect
    .element(failure.getByRole('heading', { name: "Your workspaces couldn't be loaded." }))
    .toBeVisible();
  expect(failure.element().textContent).not.toMatch(UPDATE_DESKTOP);
  expect(failure.element().textContent).not.toMatch(/Update|Download|Relaunch/);
  opened.fake.replaceEveryAnswer('workspaces.list', await readableWorkspaceList().json());
  await failure.getByRole('button', { name: 'Try again' }).click();
  await opened.shownAt('/acme');
});

test('the desktop workspace home explains how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop('/acme', legacyWorkspaceList);
  await opened.shownAt('/acme');
  const failure = workspaceListFailurePage();

  await expectUpdateBeforeTryAgain(failure);
  expect(failure.element().textContent).toMatch(UPDATE_DESKTOP);
  await expect.element(failure.getByText(UPDATE_DESKTOP)).toBeVisible();
});

test('the desktop workspace settings explain how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop('/acme/~/settings/general', legacyWorkspaceList);
  await opened.shownAt('/acme/~/settings/general');
  const failure = workspaceListFailurePage();

  await expectUpdateBeforeTryAgain(failure);
  expect(failure.element().textContent).toMatch(UPDATE_DESKTOP);
  await expect.element(failure.getByText(UPDATE_DESKTOP)).toBeVisible();
});

test('the desktop sidebar beside a workspace home explains how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop('/acme', legacyWorkspaceList);
  await opened.shownAt('/acme');

  expect(await shownWorkspaceListToast()).toMatch(UPDATE_DESKTOP);
  expectFailureAndGuidanceShownApart();
});

test('the desktop account workspaces page explains how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop('/~/account/workspaces', legacyWorkspaceList);
  await opened.shownAt('/~/account/workspaces');
  const section = page.getByRole('main');

  await expect.element(section.getByText("Couldn't load workspaces.")).toBeVisible();
  await expectUpdateBeforeTryAgain(section);
  expect(section.element().textContent).toMatch(UPDATE_DESKTOP);
  expect(section.getByText(UPDATE_DESKTOP).element().textContent).not.toContain(
    "Couldn't load workspaces.",
  );

  onTestFinished(() => onlineManager.setOnline(true));
  act(() => onlineManager.setOnline(false));
  await expect
    .element(section.getByRole('button', { name: 'Update', exact: true }))
    .not.toBeInTheDocument();
  await expect.element(section.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('the desktop account settings sidebar explains how to recover from an unreadable workspace list', async () => {
  const opened = await openSignedInDesktop('/~/account/workspaces', legacyWorkspaceList);
  await opened.shownAt('/~/account/workspaces');

  expect(await shownWorkspaceListToast()).toMatch(UPDATE_DESKTOP);
  expectFailureAndGuidanceShownApart();
  await expect
    .element(workspaceListToast().getByRole('button', { name: 'Update', exact: true }))
    .toBeVisible();
});

test('the desktop workspace home and its sidebar retry an ordinary workspace list failure', async () => {
  let workspaceList = refusedWorkspaceList;
  const opened = await openSignedInDesktop('/acme', () => workspaceList());
  await opened.shownAt('/acme');
  const failure = workspaceListFailurePage();
  const retry = failure.getByRole('button', { name: 'Try again' });

  await expect.element(retry).toBeVisible();
  expect(failure.element().textContent).not.toMatch(UPDATE_DESKTOP);
  expect(await shownWorkspaceListToast()).not.toMatch(UPDATE_DESKTOP);

  workspaceList = readableWorkspaceList;
  await retry.click();
  await expect.element(failure).not.toBeInTheDocument();
  await opened.shownAt('/acme');
});

test('the desktop workspace arrival explains how to recover from an unreadable workspace list', async () => {
  const arrival = await createdWorkspaceArrivalAfterListRead(legacyWorkspaceList);

  expect(arrival.element().textContent).toMatch(UPDATE_DESKTOP);
  await expect.element(arrival.getByText(UPDATE_DESKTOP)).toBeVisible();
  await expectUpdateBeforeTryAgain(arrival);
});

test('the desktop workspace arrival keeps its retry copy for an ordinary workspace list failure', async () => {
  const arrival = await createdWorkspaceArrivalAfterListRead(refusedWorkspaceList);

  expect(arrival.element().textContent).not.toMatch(UPDATE_DESKTOP);
});

test('the page and the toast relaunch into a downloaded update, and no other toast repeats the offer', async () => {
  const opened = await openSignedInDesktop('/acme', legacyWorkspaceList);
  await opened.shownAt('/acme');
  const failure = workspaceListFailurePage();
  await expect.element(failure).toBeVisible();
  act(() => opened.bridge.updateEvents.downloaded({ version: '9.9.9' }));

  await expect
    .element(workspaceListToast().getByRole('button', { name: 'Relaunch', exact: true }))
    .toBeVisible();
  await expect
    .poll(() => shownNotices().map(({ title }) => title))
    .toEqual(["Couldn't load workspaces."]);
  await failure.getByRole('button', { name: 'Relaunch', exact: true }).click();
  expect(opened.bridge.requests.relaunchNow).toBe(1);
});

test('an update check that finds nothing newer says so, and Try again loads the repaired list', async () => {
  let workspaceList = legacyWorkspaceList;
  const opened = await openSignedInDesktop('/acme', () => workspaceList());
  await opened.shownAt('/acme');
  const notice = workspaceListToast();

  await notice.getByRole('button', { name: 'Update', exact: true }).click();
  expect(opened.bridge.requests.checkNowReports).toEqual(['page']);
  act(() => {
    opened.bridge.updateEvents.manualCheck({ phase: 'started' });
    opened.bridge.updateEvents.manualCheck({ phase: 'settled', outcome: { kind: 'none-newer' } });
  });
  await expect
    .element(page.getByRole('dialog', { name: 'No newer version was found.' }))
    .toBeVisible();
  await expect.element(notice).toBeVisible();

  workspaceList = readableWorkspaceList;
  await notice.getByRole('button', { name: 'Try again' }).click();
  await expect.element(notice).not.toBeInTheDocument();
  await expect.element(workspaceListFailurePage()).not.toBeInTheDocument();
});

test('an app that cannot check for updates offers the download instead', async () => {
  let updateChecks: OkAboutInfo['updateChecks'] = 'available';
  const opened = await openSignedInDesktop(LOCAL_BRAIN_PATH, legacyWorkspaceList, {
    about: () => ({ ...ABOUT, updateChecks }),
  });
  await opened.shownAt(LOCAL_BRAIN_PATH);
  const menu = await openWorkspaceSwitcher();
  await expectUpdateBeforeTryAgain(menu, 'menuitem');

  updateChecks = 'unavailable';
  act(() => opened.bridge.sendAboutChanged());
  await menu.getByRole('menuitem', { name: 'Download', exact: true }).click();
  expect(opened.bridge.requests.openExternal).toEqual([expect.stringMatching(/^https:/)]);
});

test('an app built from source is told to rebuild and offered only another try', async () => {
  const opened = await openSignedInDesktop('/acme', legacyWorkspaceList, {
    updateEligibility: 'self-managed',
  });
  await opened.shownAt('/acme');

  for (const surface of [workspaceListFailurePage(), workspaceListToast()]) {
    await expect.element(surface.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect
      .element(surface.getByText('Rebuild from newer source and reopen the app'))
      .toBeVisible();
    expect(surface.element().textContent).not.toMatch(/Update|Download|Relaunch/);
  }
});
