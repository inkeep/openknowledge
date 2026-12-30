import { beforeEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cloudWorkspaceListAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { accountReturnState } from '../account-return';
import { switchToBrain } from '../brain-switch';
import type { ShellRouter } from '../router';
import { shellQueries } from '../shell-data';
import { NORTHWIND_SHARED_FILE } from '../workspace-join.test-helper';
import { CLOUD_P_ID, openTwoBrainsAndHome } from './two-brains-and-home.test-helper';

const NO_CHATS = { p: { threads: [] }, q: { threads: [] }, home: { threads: [] } };
const PAGES = {
  p: { file: 'P doc.md', route: '#/P%20doc.md', address: '~/P%20doc.md' },
  q: { file: 'Q roadmap.md', route: '#/Q%20roadmap.md', address: '#/Q%20roadmap.md' },
};
const reads = () => shellQueries(SETTINGS_API_ACCOUNT.id);
const backLink = (name: string) => page.getByRole('link', { name, exact: true });

type OpenedWindow = Awaited<ReturnType<typeof openTwoBrainsAndHome>>;

async function keepLists() {}

async function readAfresh(queryKey: readonly unknown[]) {
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
}

async function listAsMember({ desktop }: OpenedWindow) {
  desktop.endpoint.answerCloud('workspaces.list', () =>
    cloudWorkspaceListAnswer([
      { workspaceId: 'wsp_acme', alias: 'acme' },
      { workspaceId: 'wsp_sales', alias: 'sales' },
    ]),
  );
  await readAfresh(reads().workspaces().queryKey);
  await queryClient.ensureQueryData(reads().brains('wsp_acme'));
}

async function endMembership({ desktop }: OpenedWindow) {
  desktop.endpoint.answerCloud('workspaces.list', () => cloudWorkspaceListAnswer([]));
  await readAfresh(reads().workspaces().queryKey);
}

async function listAsGuest(opened: OpenedWindow) {
  const { desktop } = opened;
  await endMembership(opened);
  const brain = await queryClient.ensureQueryData(reads().brain(CLOUD_P_ID));
  desktop.endpoint.answerCloud('brains.list', () => ({
    items: [{ ...brain, workspaceStanding: 'guest' }],
    nextCursor: null,
  }));
  await readAfresh(reads().discoveredBrains().queryKey);
}

async function sharePage({ desktop }: OpenedWindow, address: string, standing: 'guest' | 'member') {
  const url = new URL(address, window.location.origin).href;
  desktop.endpoint.answerCloud('me.sharedDocuments.list', () => ({
    items: [
      {
        ...NORTHWIND_SHARED_FILE,
        brainId: CLOUD_P_ID,
        workspaceId: 'wsp_acme',
        workspaceAlias: 'acme',
        workspaceStanding: standing,
        url,
      },
    ],
    nextCursor: null,
  }));
  await readAfresh(reads().sharedFiles().queryKey);
}

async function listAsPageGuest(opened: OpenedWindow) {
  await endMembership(opened);
  await sharePage(opened, `${opened.paths.p}${PAGES.p.address}`, 'guest');
}

async function listAsGuestOfAnotherBrain(opened: OpenedWindow) {
  await endMembership(opened);
  await sharePage(opened, `/acme/other/${PAGES.p.address}`, 'guest');
}

async function listAsMemberGivenAPage(opened: OpenedWindow) {
  opened.desktop.endpoint.answerCloud('workspaces.brains.list', () => ({
    items: [],
    nextCursor: null,
  }));
  await listAsMember(opened);
  await readAfresh(reads().brains('wsp_acme').queryKey);
  await sharePage(opened, `${opened.paths.p}${PAGES.p.address}`, 'member');
}

function shownAt(router: ShellRouter, address: string): Promise<void> {
  return new Promise((resolve) => {
    const settleAt = (href: string | undefined) => {
      if (href !== address) return;
      stop();
      resolve();
    };
    const stop = router.subscribe('onResolved', ({ toLocation }) => settleAt(toLocation.href));
    settleAt(router.state.resolvedLocation?.href);
  });
}

async function openPage({ desktop, paths }: OpenedWindow, place: 'p' | 'q'): Promise<string> {
  const { file, route, address } = PAGES[place];
  const [, workspace = '', brain = ''] = paths[place].split('/');
  await switchToBrain(desktop.router, {
    workspace,
    brain,
    brainId: null,
    name: brain,
    hash: route,
    focus: 'stay',
  });
  await expect.element(page.getByRole('button', { name: `Close ${file}` })).toBeVisible();
  await shownAt(desktop.router, `${paths[place]}${address}`);
  return `${paths[place]}${address}`;
}

async function followBackLink({ desktop }: OpenedWindow, name: string, address: string) {
  const back = backLink(name);
  await expect.element(back).toHaveAttribute('href', address);
  await back.click();
  await shownAt(desktop.router, address);
  await expect.element(back).not.toBeInTheDocument();
}

beforeEach(async () => {
  localStorage.clear();
  await page.viewport(1280, 800);
});

test.each([
  { from: "a member's Cloud brain", place: 'p', pInCloud: true, list: listAsMember },
  { from: "a guest's Cloud brain", place: 'p', pInCloud: true, list: listAsGuest },
  { from: 'a brain on this computer', place: 'q', pInCloud: true, list: keepLists },
  { from: 'a brain on this computer, signed out', place: 'q', pInCloud: false, list: keepLists },
  { from: "This Mac's Home", place: 'home', pInCloud: true, list: keepLists },
  { from: "This Mac's Home, signed out", place: 'home', pInCloud: false, list: keepLists },
] as const)(
  'Settings opened from the app menu leads back to $from',
  async ({ place, pInCloud, list }) => {
    const opened = await openTwoBrainsAndHome(NO_CHATS, {
      start: place === 'p' ? 'p' : 'q',
      pInCloud,
    });
    const { desktop, goTo, paths } = opened;
    await list(opened);
    if (place === 'home') await goTo('home');
    desktop.bridge.sendTarget({ kind: 'settings', section: 'agent-connections' });
    await shownAt(desktop.router, '/~/account/agent-connections');

    await followBackLink(opened, place === 'home' ? 'Back to app' : 'Back to brain', paths[place]);
  },
);

test.each([
  {
    settings: "another workspace's settings",
    place: 'p',
    list: listAsMember,
    address: '/sales/~/settings/general',
    announced: 'P',
  },
  {
    settings: 'account settings that name the brain',
    place: 'p',
    list: listAsMember,
    address: '/~/account/agent-connections',
    origin: { workspace: 'acme', project: 'p' },
    announced: 'P',
  },
  {
    settings: 'account settings',
    place: 'q',
    list: listAsMember,
    address: '/~/account/agent-connections',
    announced: 'Q',
  },
  {
    settings: "a page guest's account settings",
    place: 'p',
    list: listAsPageGuest,
    address: '/~/account/agent-connections',
    announced: NORTHWIND_SHARED_FILE.title,
  },
  {
    settings: "a member's account settings, given only that page,",
    place: 'p',
    list: listAsMemberGivenAPage,
    address: '/~/account/agent-connections',
    announced: NORTHWIND_SHARED_FILE.title,
  },
] as const)(
  'the page open in brain $place is where $settings lead back to',
  async ({ place, list, address, origin, announced }) => {
    const opened = await openTwoBrainsAndHome(NO_CHATS, { start: place, pInCloud: true });
    await list(opened);
    const pageAddress = await openPage(opened, place);
    await opened.desktop.router.navigate({ href: address, state: accountReturnState(origin) });
    await shownAt(opened.desktop.router, address);

    await followBackLink(opened, 'Back to brain', pageAddress);
    await expect
      .element(page.getByRole('status').filter({ hasText: /^Open(ing|ed) / }))
      .toMatchTextContent(new RegExp(`^Open(ing|ed) ${announced}$`));
  },
);

test("a guest whose shared page is in another brain is led Home, not to the page they can't open", async () => {
  const opened = await openTwoBrainsAndHome(NO_CHATS, { start: 'p', pInCloud: true });
  await listAsGuestOfAnotherBrain(opened);
  await openPage(opened, 'p');
  await opened.desktop.router.navigate({ href: '/~/account/agent-connections' });

  await expect.element(backLink('Back to app')).toHaveAttribute('href', '/acme');
});

test('Settings reached again with the browser history leads back to the brain it was opened from', async () => {
  const opened = await openTwoBrainsAndHome(NO_CHATS, { start: 'p', pInCloud: true });
  const { desktop, goTo, paths } = opened;
  desktop.endpoint.answerCloud('me.sessions.list', () => ({ items: [], nextCursor: null }));
  await listAsMember(opened);
  await page.getByRole('button', { name: /^Account menu for / }).click();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await expect.element(backLink('Back to brain')).toHaveAttribute('href', paths.p);
  const settings = desktop.router.state.location.href;
  await goTo('q');
  desktop.router.history.back();
  await shownAt(desktop.router, settings);

  await expect.element(backLink('Back to brain')).toHaveAttribute('href', paths.p);
});
