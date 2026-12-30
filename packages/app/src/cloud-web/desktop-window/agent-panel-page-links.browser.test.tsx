import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { paneButton } from '@/components/pane-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { type PaneVisibilityRequest, paneVisibilityStore } from '@/lib/pane-visibility-store';
import {
  agentSays,
  asksForPermission,
  chatOf,
  chatPanel,
  chatTab,
  EVERY_PLACE,
  forgetAgentsBetweenTests,
  openOnQWithPHeld,
  recordOf,
  subscribedThreads,
  tabsRememberedAfterLeaving,
  uploadThatHoldsTheWindow,
  withNoFolders,
} from './held-chats.test-helper';
import {
  CLOUD_P_ID,
  openTwoBrainsAndHome,
  P_ID,
  type PlaceChats,
  type TwoBrainsAndHome,
  type TwoBrainsAndHomeOptions,
} from './two-brains-and-home.test-helper';

forgetAgentsBetweenTests();

function chatSaying(place: 'p' | 'q', text: string): PlaceChats {
  return chatOf(place, 'ready', [
    { kind: 'user_message', content: `${place} question`, ts: 10 },
    agentSays(text, 11),
  ]);
}

function chatLinkingPages(place: 'p' | 'q' = 'p'): PlaceChats {
  return chatOf(place, 'ready', [
    {
      kind: 'user_message',
      content: `${place} question`,
      attachments: ['P doc.md', 'Q roadmap.md'].map((path) => ({
        kind: 'project-file' as const,
        path,
        name: path,
      })),
      ts: 10,
    },
    agentSays('See [P page](P%20doc.md) and [Q page](Q%20roadmap.md).', 11),
  ]);
}

function linkInP(name: string) {
  return chatPanel('p').getByRole('link', { name });
}

function pageLinksInP(): readonly (string | null)[] {
  return Array.from(
    chatPanel('p')
      .element()
      .querySelectorAll('[data-testid="agent-thread-doc-link"], a[data-attachment-kind]'),
    (link) => link.textContent,
  );
}

function pageListingsOf(brainId: string) {
  return queryClient.getQueryCache().findAll({
    predicate: ({ queryKey }) =>
      queryKey.at(-1) === 'place-pages' && JSON.stringify(queryKey).includes(brainId),
  });
}

function pageListingReadsOf(brainId: string): readonly string[] {
  return [...new Set(pageListingsOf(brainId).map((query) => query.state.fetchStatus))];
}

function failedPageListingReadsOf(brainId: string): number {
  return pageListingsOf(brainId).reduce(
    (failures, query) => failures + query.state.fetchFailureCount,
    0,
  );
}

async function reloadedOnQ(options: TwoBrainsAndHomeOptions = {}): Promise<TwoBrainsAndHome> {
  const agentTabs =
    options.agentTabs ?? (await tabsRememberedAfterLeaving('p', { pInCloud: options.pInCloud }));
  return openTwoBrainsAndHome(
    { ...EVERY_PLACE, p: chatLinkingPages() },
    { ...options, start: 'q', agentTabs },
  );
}

test("after a reload on Q, page links in P's restored chat link P's pages before P is opened again, and each kind of link opens its page in P", async () => {
  const window = await reloadedOnQ();
  await paneButton('Agents').click();
  await expect.element(page.getByRole('link', { name: /^Q roadmap/ })).toBeVisible();
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(linkInP('P page')).toBeVisible();
  expect(pageLinksInP()).toEqual(['@P doc.md', 'P page']);
  expect(globalThis.location.pathname).toBe(window.paths.q);

  const pagePath = `${window.paths.p}#/P doc.md`;
  await linkInP('P page').click();
  await expect
    .poll(() => decodeURIComponent(`${globalThis.location.pathname}${globalThis.location.hash}`))
    .toBe(pagePath);
  await window.arrived('p');

  await window.goTo('q');
  await chatTab('p').click();
  await linkInP('@P doc.md').click();
  await expect
    .poll(() => decodeURIComponent(`${globalThis.location.pathname}${globalThis.location.hash}`))
    .toBe(pagePath);
  await window.arrived('p');
});

test('after a reload on Q, the restored chat of a Cloud brain P opened by another account asks nothing of P as that account', async () => {
  const remembered = JSON.stringify(await tabsRememberedAfterLeaving('p', { pInCloud: true }));
  const signedIn = `"accountId":"${SETTINGS_API_ACCOUNT.id}"`;
  expect(remembered).toContain(signedIn);

  const after = await reloadedOnQ({
    agentTabs: JSON.parse(remembered.replaceAll(signedIn, '"accountId":"user_before"')),
    pInCloud: true,
  });
  await paneButton('Agents').click();
  await expect.element(chatPanel('p').getByText(/See/)).toBeVisible();
  await expect.poll(() => pageListingReadsOf(CLOUD_P_ID)).toEqual(['idle']);

  expect(pageLinksInP()).toEqual([]);
  expect(
    after.desktop.endpoint.requests
      .map((request) => request.url.pathname)
      .filter((path) => path.endsWith('/files')),
  ).toEqual([]);
});

test("after a reload on Q from before the window knew P's folder, P is opened for its pages only while the Agents panel is shown, also when the first read failed", async () => {
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retryDelay: 60_000 },
  });
  onTestFinished(() => queryClient.setDefaultOptions(defaults));
  const remembered = await tabsRememberedAfterLeaving('p');
  expect(recordOf(remembered).places.map((place) => place.pin.brain)).not.toContain(null);
  const window = await reloadedOnQ({
    agentTabs: withNoFolders(remembered),
    refusePListingOnce: true,
  });
  await expect.poll(() => subscribedThreads(window.servers.p)).toContain('p-chat');
  await expect.poll(() => document.querySelector('[data-agent-guest-outlet]')).not.toBeNull();
  await expect.poll(() => pageListingReadsOf(P_ID)).toEqual(['idle']);
  expect(window.openedBrains()).toEqual(['q']);

  await paneButton('Agents').click();
  await expect.poll(() => failedPageListingReadsOf(P_ID)).toBe(1);
  expect(window.openedBrains()).toEqual(['q', 'p']);

  await paneButton('Agents').click();
  await expect.poll(() => pageListingReadsOf(P_ID)).toEqual(['idle']);
  expect(window.openedBrains()).toEqual(['q', 'p']);

  await paneButton('Agents').click();
  await expect.element(linkInP('P page')).toBeVisible();
});

async function pWorksWhileQIsShown(options: TwoBrainsAndHomeOptions = {}) {
  const window = await openTwoBrainsAndHome(
    {
      ...EVERY_PLACE,
      p: chatOf('p', 'running', [
        { kind: 'user_message', content: 'p question', ts: 10 },
        { kind: 'turn_started', ts: 11 },
      ]),
    },
    options,
  );
  await paneButton('Agents').click();
  await expect.element(chatTab('p')).toBeVisible();
  await expect.element(page.getByRole('link', { name: /^P doc/ })).toBeVisible();
  await window.goTo('q');
  await chatTab('p').click();
  return window;
}

function pSays(window: TwoBrainsAndHome, text: string): void {
  window.servers.p.emit('p-chat', agentSays(text, Date.now()));
}

function turnEnded(): ThreadEvent {
  return { kind: 'turn_ended', stopReason: 'end_turn', ts: Date.now() };
}

test("in a Cloud brain P's chat P's pages stay links after the window goes to Q, and a page P's agent creates there is linked once the agent finishes its turn, and one opens its page in P", async () => {
  const window = await pWorksWhileQIsShown({ pInCloud: true });
  window.createPageInP('P new.md');
  pSays(window, 'I wrote [New page](P%20new.md) beside [P page](P%20doc.md).');
  await expect.element(linkInP('P page')).toBeVisible();
  expect(pageLinksInP()).toEqual(['P page']);

  window.servers.p.emit('p-chat', turnEnded());

  await expect.element(linkInP('New page')).toBeVisible();
  expect(pageLinksInP()).toEqual(['New page', 'P page']);
  expect(globalThis.location.pathname).toBe(window.paths.q);

  await linkInP('P page').click();
  await expect
    .poll(() => decodeURIComponent(globalThis.location.pathname))
    .toBe(`${window.paths.p}~/P doc.md`);
  await window.arrived('p');
});

const LONGER_THAN_THE_FOLLOW_UP_MS = 3_000;

function holdFollowUpReads(): { readonly pass: () => void } {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return { pass: () => vi.advanceTimersByTime(LONGER_THAN_THE_FOLLOW_UP_MS) };
}

async function expectPListingsRead(window: TwoBrainsAndHome, opened: number): Promise<void> {
  await expect
    .poll(() => ({ opened: window.openedBrains().length, reading: pageListingReadsOf(P_ID) }))
    .toEqual({ opened, reading: ['idle'] });
}

test("P's page list is read twice for P's agent finishing a turn on Q, and not for what the agent streams before or after, so a page that reaches the list late is still linked, and Q's never is", async () => {
  const window = await pWorksWhileQIsShown();
  const openedBefore = window.openedBrains().length;
  for (const word of ['one', 'two', 'three']) pSays(window, ` ${word}`);
  pSays(window, ' [New page](P%20new.md) `P doc.md` `Q roadmap.md`');
  await expect.element(chatPanel('p').getByText(/one two three/)).toBeVisible();
  await expect.poll(pageLinksInP).toEqual(['P doc.md']);
  expect(window.openedBrains().length).toBe(openedBefore);

  window.createPageInPAfterNextListing('P new.md');
  const followUps = holdFollowUpReads();
  window.servers.p.emit('p-chat', turnEnded());
  await expectPListingsRead(window, openedBefore + 1);
  expect(pageLinksInP()).toEqual(['P doc.md']);
  followUps.pass();
  await expectPListingsRead(window, openedBefore + 2);
  await expect.poll(pageLinksInP).toEqual(['New page', 'P doc.md']);

  for (const word of ['four', 'five', 'six']) pSays(window, ` ${word}`);
  await expect.element(chatPanel('p').getByText(/four five six/)).toBeVisible();
  followUps.pass();
  await expectPListingsRead(window, openedBefore + 2);
});

test("a page P's agent created is linked on Q once the agent asks for permission, and a second read of P's page list that fails is retried once and then left alone", async () => {
  retryReadsAtOnce();
  const window = await pWorksWhileQIsShown();
  const openedBefore = window.openedBrains().length;
  window.createPageInP('P new.md');
  pSays(window, 'I wrote [New page](P%20new.md).');
  const followUps = holdFollowUpReads();
  window.servers.p.emit('p-chat', asksForPermission('p', Date.now()));
  await expect.element(linkInP('New page')).toBeVisible();
  await expectPListingsRead(window, openedBefore + 1);
  window.refusePListings();

  followUps.pass();
  await expectPListingsRead(window, openedBefore + 3);
  followUps.pass();
  await expectPListingsRead(window, openedBefore + 3);
  await expect.element(linkInP('New page')).toBeVisible();
});

test("after a reload on Q, a link to a heading in a Cloud brain P's chat opens its page at that heading once P can be reached again", async () => {
  const window = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, p: chatSaying('p', 'See [P page](P%20doc.md#plans).') },
    {
      start: 'q',
      agentTabs: await tabsRememberedAfterLeaving('p', { pInCloud: true }),
      pInCloud: true,
    },
  );
  await paneButton('Agents').click();
  const reconnect = window.cutOffCloudP({ retryAfter: '3600' });

  await linkInP('P page').click();
  const waiting = page.getByRole('dialog', {
    name: "Can't reach the cloud. Retrying automatically.",
  });
  await expect.element(waiting).toBeVisible();
  reconnect();
  const panes: PaneVisibilityRequest[] = [];
  onTestFinished(paneVisibilityStore.subscribeRequests((request) => panes.push(request)));
  await waiting.getByRole('button', { name: 'Try again' }).click();

  await window.arrived('p');
  await expect
    .element(page.getByRole('treeitem', { name: 'P doc.md' }))
    .toHaveAttribute('aria-selected', 'true');
  expect(decodeURIComponent(`${globalThis.location.pathname}${globalThis.location.hash}`)).toBe(
    `${window.paths.p}#/P doc.md#plans`,
  );
  expect(panes).toContainEqual({ pane: 'editor', open: true });
});

test("page links in Q's restored chat go to Q while a Cloud brain is on screen, also when the window left Q before it knew Q's folder", async () => {
  const window = await openTwoBrainsAndHome(
    { ...EVERY_PLACE, q: chatLinkingPages('q') },
    {
      pInCloud: true,
      agentTabs: withNoFolders(await tabsRememberedAfterLeaving('q', { pInCloud: true })),
    },
  );
  await paneButton('Agents').click();
  await chatTab('q').click();
  await expect.element(chatPanel('q').getByRole('link', { name: '@Q roadmap.md' })).toBeVisible();
  await chatPanel('q').getByRole('link', { name: 'Q page' }).click();
  await window.desktop.shownAt(window.paths.q);
  await expect.poll(() => globalThis.location.hash).toBe('#/Q%20roadmap.md');
  await window.arrived('q');
});

const REVEALED_IN_P = 'p: outside /fixture/P data.csv';

test("a link in P's chat while Q is shown switches the window to P: a file opens once P has finished opening, and a document is shown", async () => {
  const window = await openOnQWithPHeld({
    p: chatSaying('p', 'See [P doc](#/P%20doc.md) and [P data](/fixture/P%20data.csv).'),
  });
  await chatTab('p').click();
  const releaseP = window.holdOpen('p');

  await linkInP('P data').click();
  await expect.poll(() => globalThis.location.pathname).toBe(window.paths.p);
  await expect.poll(() => document.querySelector('[data-slot="project-skeleton"]')).not.toBeNull();
  expect(window.revealedFiles()).toEqual([]);
  releaseP();
  await window.desktop.shownAt(window.paths.p);
  await expect.poll(window.revealedFiles).toEqual([REVEALED_IN_P]);

  await window.goTo('q');
  await chatTab('p').click();
  await linkInP('P doc').click();
  await window.desktop.shownAt(window.paths.p);
  await expect.poll(() => globalThis.location.hash).toBe('#/P%20doc.md');
  await expect.element(chatTab('p')).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByText('The text of P doc.md', { exact: true })).toBeVisible();
  expect(window.revealedFiles()).toEqual([REVEALED_IN_P]);
});

test("a file link in P's chat while Q is shown opens nothing when the switch to P is declined, and opens once when it is asked for again", async () => {
  const window = await openOnQWithPHeld({
    p: chatSaying('p', 'See [P data](/fixture/P%20data.csv).'),
  });
  await chatTab('p').click();
  const upload = uploadThatHoldsTheWindow();

  await linkInP('P data').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Keep uploading' }).click();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(globalThis.location.pathname).toBe(window.paths.q);

  upload.finish();
  await linkInP('P data').click();
  await window.desktop.shownAt(window.paths.p);
  await expect.poll(window.revealedFiles).toContain(REVEALED_IN_P);
  expect(window.revealedFiles()).toEqual([REVEALED_IN_P]);
});
