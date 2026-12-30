import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { readRecoveredEdits } from '@/editor/recovered-edits';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  offlineRouteEntry,
  readRouteBrain,
  readRouteBrains,
  rememberRouteBrain,
} from '@/lib/offline-routes';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { hasUnsentDocuments } from '@/lib/unsent-documents';
import { switchToWorkspace } from '../brain-switch';
import { goToCloudPage } from './cloud-page';
import { DESKTOP_CLOUD_SERVER } from './desktop-window.test-helper';
import { goToBrain } from './go-to-brain';
import {
  acmeInCloud,
  type BrainWithOnePage,
  chooseInTheSidebar,
  IDEAS_IN_PLANS,
  NEW_PLANS,
  NOTES,
  type OpenedOnABrain,
  openWindowAt,
  openWindowOnPlans,
  PLANS,
  pageOf,
  targetAt,
  textAtCloudOf,
  textOf,
  WORKSPACE,
} from './one-page-brains.test-helper';
import { desktopWindowRouter } from './window-router';

beforeEach(() => {
  localStorage.clear();
});

const LINK_TO_PLANS = {
  kind: 'cloud-page',
  server: DESKTOP_CLOUD_SERVER,
  path: '/acme/plans/~/roadmap.md',
} as const;

const recoveryCopyOfPlans = () =>
  page.getByRole('heading', { name: /^A recovery copy of roadmap is saved/ }).first();

function storageOfPlans() {
  const { brainId } = targetAt(PLANS).brain;
  const brain = {
    host: 'cloud',
    account: { server: DESKTOP_CLOUD_SERVER, accountId: SETTINGS_API_ACCOUNT.id },
    brainId,
  } as const;
  return { per: 'brain', brain } as const;
}

async function recoveredFromPlans(): Promise<string> {
  const copies = await readRecoveredEdits({ namespace: null, storageScope: storageOfPlans() });
  return copies.map(({ markdown }) => markdown).join('\n');
}

const notAvailable = () => page.getByRole('heading', { name: "This page isn't available" });

function reachCloudAfter(wait: (url: string) => Promise<void>): void {
  const cloud = globalThis.fetch;
  routePublicApiRequests(window, async (_scope, url, init) => {
    await wait(String(url));
    return cloud(url, init);
  });
}

function holdEveryCloudAnswer(): () => void {
  const held = Promise.withResolvers<void>();
  reachCloudAfter(() => held.promise);
  onTestFinished(() => held.resolve());
  return () => {
    held.resolve();
  };
}

function loseTheConnection(): () => void {
  let lost = true;
  reachCloudAfter(async () => {
    if (lost) throw new TypeError('Failed to fetch');
  });
  return () => {
    lost = false;
    window.dispatchEvent(new Event('online'));
  };
}

function changeInCloud(
  cloud: SettingsApiFake,
  { brainId }: BrainWithOnePage,
  change: { readonly alias?: string; readonly name?: string },
): void {
  const state = cloud.brains.get(brainId);
  if (state === undefined) throw new Error('The fixture must have that brain');
  Object.assign(state.brain, change);
}

function watchFor(brain: BrainWithOnePage): () => boolean {
  let shown = false;
  const watching = new MutationObserver(() => {
    shown ||= textOf(brain).query() !== null;
  });
  watching.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => watching.disconnect());
  return () => shown;
}

function switchToTheWorkspaceAt({ brainId, name }: BrainWithOnePage): Promise<void> {
  return switchToWorkspace(desktopWindowRouter(), {
    workspace: WORKSPACE.alias,
    name: WORKSPACE.name,
    landing: async () => ({
      workspace: WORKSPACE.alias,
      brain: PLANS.alias,
      brainId,
      name,
      refreshBrains: () => undefined,
      focus: 'stay',
    }),
  });
}

const savedAddresses = () => readRouteBrains().map(({ brainPath }) => brainPath);

async function afterPlansWasOpenedHereBefore(): Promise<SettingsApiFake> {
  const cloud = acmeInCloud();
  const window = await openWindowOnPlans();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'true');
  await window.saved(PLANS);
  await window.close();
  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
  return cloud;
}

test('a Cloud brain opened here before shows its saved page while every answer from Cloud is still out', async () => {
  await afterPlansWasOpenedHereBefore();
  const answer = holdEveryCloudAnswer();

  await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();

  answer();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'true');
  expect(window.location.pathname).toMatch(/^\/acme\/plans\//);
});

test('a Cloud brain opened here before shows its saved page when chosen in the sidebar, while every answer from Cloud is still out', async () => {
  acmeInCloud();
  const opened = await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();
  await chooseInTheSidebar(NOTES);
  await expect.element(textOf(NOTES)).toBeVisible();
  await opened.saved(NOTES);
  await chooseInTheSidebar(PLANS);
  await expect.element(textOf(PLANS)).toBeVisible();
  holdEveryCloudAnswer();

  await chooseInTheSidebar(NOTES);

  await expect.element(textOf(NOTES)).toBeVisible();
});

test('someone removed from a Cloud brain sees their saved page only until Cloud answers, and not again after that', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  const answer = holdEveryCloudAnswer();
  const removed = await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();

  answer();

  await expect.element(notAvailable()).toBeVisible();
  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
  await removed.close();
  loseTheConnection();
  await openWindowOnPlans();
  await expect
    .element(page.getByRole('heading', { name: "Couldn't open this brain" }))
    .toBeVisible();
  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
});

test('a sign-in that Cloud no longer accepts leads from the saved page to the signed-out page', async () => {
  await afterPlansWasOpenedHereBefore();
  const refusing = Promise.withResolvers<OpenedOnABrain>();
  routePublicApiRequests(window, async () =>
    (await refusing.promise).endpoint.stateAnswer('signed_out'),
  );
  const opened = await openWindowOnPlans();
  onTestFinished(() => refusing.resolve(opened));
  await expect.element(textOf(PLANS)).toBeVisible();

  opened.endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  refusing.resolve(opened);
  opened.endpoint.sendEvent('account');

  await expect.element(page.getByRole('heading', { name: "You're signed out" })).toBeVisible();
  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
});

test('what someone typed before Cloud refused them stays on their computer as a recovery copy', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  const answer = holdEveryCloudAnswer();
  await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed too late.');

  answer();

  await expect.element(notAvailable()).toBeVisible();
  await expect.element(recoveryCopyOfPlans()).toBeVisible();
});

test('an editor made a viewer can only view their saved page once Cloud has answered, and still sees what they typed', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.setBrainRole(PLANS.brainId, 'viewer');
  const answer = holdEveryCloudAnswer();
  await openWindowOnPlans();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'true');
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed too late.');

  answer();

  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'false');
  await expect
    .element(page.getByText(`${PLANS.text} Typed too late.`, { exact: true }))
    .toBeVisible();
});

test('a Cloud brain opened here before opens from its saved page without a connection', async () => {
  await afterPlansWasOpenedHereBefore();
  loseTheConnection();

  await openWindowOnPlans();

  await expect.element(textOf(PLANS)).toBeVisible();
  await expect.element(page.getByText('Reconnecting…')).toBeVisible();
  await expect.element(textOf(PLANS)).toBeVisible();
});

test.each([
  ['without a connection', () => void loseTheConnection()],
  ['while every answer from Cloud is still out', () => void holdEveryCloudAnswer()],
])('a link to a page shows the saved page %s', async (_when, reachCloud) => {
  await afterPlansWasOpenedHereBefore();
  reachCloud();

  await openWindowAt(LINK_TO_PLANS);

  await expect.element(textOf(PLANS)).toBeVisible();
});

test('a brain asked for by its ID from another brain shows its saved page without a connection', async () => {
  await afterPlansWasOpenedHereBefore();
  await openWindowAt(targetAt(NOTES));
  await expect.element(textOf(NOTES)).toBeVisible();
  loseTheConnection();

  const { brain, destination } = targetAt(PLANS);
  await goToBrain(desktopWindowRouter(), brain, { focus: 'heading', destination });

  await expect.element(textOf(PLANS)).toBeVisible();
});

test('a Cloud brain that got another address since it was opened here opens at that address, with what was typed meanwhile', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  changeInCloud(cloud, PLANS, { alias: 'plans-2027' });
  const answer = holdEveryCloudAnswer();
  await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed before the answer.');

  answer();

  await expect.poll(() => window.location.pathname).toMatch(/^\/acme\/plans-2027\//);
  await expect
    .element(page.getByText(`${PLANS.text} Typed before the answer.`, { exact: true }))
    .toBeVisible();
  await expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'true');
  expect(savedAddresses()).toEqual(['/acme/plans-2027']);
});

test.each([
  ['was deleted', (cloud: SettingsApiFake) => cloud.brains.delete(PLANS.brainId)],
  [
    'got another address',
    (cloud: SettingsApiFake) => changeInCloud(cloud, PLANS, { alias: 'plans-2027' }),
  ],
])('a new brain at the address of one that %s opens from the sidebar', async (_how, leaveIt) => {
  const cloud = await afterPlansWasOpenedHereBefore();
  leaveIt(cloud);
  changeInCloud(cloud, NEW_PLANS, { alias: PLANS.alias });
  await openWindowAt(targetAt(NOTES));
  await expect.element(textOf(NOTES)).toBeVisible();
  const plansShown = watchFor(PLANS);

  await chooseInTheSidebar(NEW_PLANS);

  await expect.element(page.getByRole('heading', { name: NEW_PLANS.name })).toBeInTheDocument();
  await page.getByRole('treeitem', { name: NEW_PLANS.page }).click();
  await expect.element(textOf(NEW_PLANS)).toBeVisible();
  expect(plansShown()).toBe(false);
});

test.each([
  [
    'was deleted',
    (cloud: SettingsApiFake) => cloud.brains.delete(PLANS.brainId),
    async (cloud: SettingsApiFake) => {
      await expect.element(notAvailable()).toBeVisible();
      await expect.element(recoveryCopyOfPlans()).toBeVisible();
      const asked = cloud.requests.length;
      window.dispatchEvent(new Event('online'));
      await expect.poll(() => cloud.requests.length).toBeGreaterThan(asked);
      await expect.poll(() => queryClient.isFetching()).toBe(0);
      await expect.element(notAvailable()).toBeVisible();
    },
  ],
  [
    'got another address',
    (cloud: SettingsApiFake) => changeInCloud(cloud, PLANS, { alias: 'plans-2027' }),
    async () => {
      await expect
        .poll(() => window.location.pathname, { timeout: 10_000 })
        .toMatch(/^\/acme\/plans-2027\//);
      await expect
        .element(page.getByText(`${PLANS.text} Typed on a train.`, { exact: true }))
        .toBeVisible();
    },
  ],
])(
  'a window sent to a brain without a connection stays with it when that brain %s and a new one took its address',
  async (_how, leaveIt, endsWithIt) => {
    const cloud = await afterPlansWasOpenedHereBefore();
    const comeBack = loseTheConnection();
    await openWindowOnPlans();
    await textOf(PLANS).click();
    await userEvent.keyboard('{End} Typed on a train.');
    leaveIt(cloud);
    changeInCloud(cloud, NEW_PLANS, { alias: PLANS.alias });

    comeBack();

    await endsWithIt(cloud);
    await expect.element(textOf(NEW_PLANS)).not.toBeInTheDocument();
  },
);

test('a new brain at the address of a deleted one opens from a workspace switch', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  changeInCloud(cloud, NEW_PLANS, { alias: PLANS.alias });
  await openWindowAt(targetAt(NOTES));
  await expect.element(textOf(NOTES)).toBeVisible();
  const plansShown = watchFor(PLANS);

  await switchToTheWorkspaceAt(NEW_PLANS);

  await expect.element(page.getByRole('heading', { name: NEW_PLANS.name })).toBeInTheDocument();
  expect(plansShown()).toBe(false);
});

test('a new brain at the address of a deleted one opens by its ID without showing the deleted one', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  changeInCloud(cloud, NEW_PLANS, { alias: PLANS.alias });
  const plansShown = watchFor(PLANS);

  await openWindowAt(targetAt(NEW_PLANS));

  await expect.element(textOf(NEW_PLANS)).toBeVisible();
  expect(plansShown()).toBe(false);
});

test('a brain renamed since it was opened here is saved for the next start under its new name', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  changeInCloud(cloud, PLANS, { name: 'Roadmap 2027' });

  await openWindowOnPlans();

  await expect.element(page.getByRole('heading', { name: 'Roadmap 2027' })).toBeInTheDocument();
  await expect
    .poll(() => offlineRouteEntry('/acme/plans', DESKTOP_CLOUD_SERVER)?.name)
    .toBe('Roadmap 2027');
});

test('someone removed who typed and went to another brain before the refusal sees the words when they come back, and they stay on the computer after the next refusal', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  const holdTheRefusal = () => {
    const refusal = cloud.hold('brains.get', { only: ({ url }) => url.endsWith(PLANS.brainId) });
    onTestFinished(refusal.release);
    return refusal;
  };
  const first = holdTheRefusal();
  await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed before leaving.');
  await first.reached;
  await chooseInTheSidebar(NOTES);
  await expect.element(textOf(NOTES)).toBeVisible();
  first.release();
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(savedAddresses()).toContain('/acme/plans');
  const second = holdTheRefusal();

  const { brain, destination } = targetAt(PLANS);
  await goToBrain(desktopWindowRouter(), brain, { focus: 'heading', destination });
  await expect
    .element(page.getByText(`${PLANS.text} Typed before leaving.`, { exact: true }))
    .toBeVisible();
  second.release();

  await expect.element(notAvailable()).toBeVisible();
  expect(hasUnsentDocuments(storageOfPlans())).toBe(true);
  expect(savedAddresses()).toContain('/acme/plans');
});

test('words typed without a connection in a page that is not open stay marked as unsent after a refusal, and so does the way back to them', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  const online = await openWindowAt(targetAt(IDEAS_IN_PLANS));
  await expect.element(textOf(IDEAS_IN_PLANS)).toBeVisible();
  await online.saved(IDEAS_IN_PLANS);
  await online.close();
  const comeBack = loseTheConnection();
  const offline = await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed on a train.');
  await offline.saved(PLANS);
  await offline.close();
  cloud.brains.delete(PLANS.brainId);
  comeBack();
  const refusal = cloud.hold('brains.get', { only: ({ url }) => url.endsWith(PLANS.brainId) });
  onTestFinished(refusal.release);
  await openWindowAt(targetAt(IDEAS_IN_PLANS));
  await expect.element(textOf(IDEAS_IN_PLANS)).toBeVisible();

  refusal.release();

  await expect.element(notAvailable()).toBeVisible();
  expect(await recoveredFromPlans()).toBe('');
  expect(hasUnsentDocuments(storageOfPlans())).toBe(true);
  expect(savedAddresses()).toContain('/acme/plans');
});

test('a refusal keeps the way back to words of an earlier visit, which are in no recovery copy', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  const comeBack = loseTheConnection();
  const offline = await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed on a train.');
  await offline.saved(PLANS);
  await offline.close();
  cloud.brains.delete(PLANS.brainId);
  comeBack();

  await openWindowAt(LINK_TO_PLANS);

  await expect.element(notAvailable()).toBeVisible();
  expect(hasUnsentDocuments(storageOfPlans())).toBe(true);
  expect(savedAddresses()).toContain('/acme/plans');
});

test('a link to the old address of a brain opens it at its new address, with what was typed without a connection', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  const comeBack = loseTheConnection();
  const offline = await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed on a train.');
  await offline.saved(PLANS);
  await offline.close();
  changeInCloud(cloud, PLANS, { alias: 'plans-2027' });
  comeBack();

  await openWindowAt(LINK_TO_PLANS);

  await expect.poll(() => window.location.pathname).toMatch(/^\/acme\/plans-2027\//);
  await expect
    .element(page.getByText(`${PLANS.text} Typed on a train.`, { exact: true }))
    .toBeVisible();
  expect(await recoveredFromPlans()).toBe('');
});

test('a 403 that does not come from Cloud keeps the saved page, and what was typed is sent once Cloud answers', async () => {
  await afterPlansWasOpenedHereBefore();
  const cloud = globalThis.fetch;
  let blocked = true;
  routePublicApiRequests(window, (_scope, url, init) =>
    blocked
      ? Promise.resolve(new Response('<h1>Blocked by your network</h1>', { status: 403 }))
      : cloud(url, init),
  );
  await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed behind a proxy.');
  await expect
    .element(page.getByText(`${PLANS.text} Typed behind a proxy.`, { exact: true }))
    .toBeVisible();

  blocked = false;

  await expect
    .poll(() => textAtCloudOf(PLANS), { timeout: 20_000 })
    .toContain('Typed behind a proxy.');
  expect(await recoveredFromPlans()).toBe('');
});

test('a link to a new brain at the address of a deleted one opens it in the window that says the old one is gone', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  changeInCloud(cloud, NEW_PLANS, { alias: PLANS.alias });
  await openWindowOnPlans();
  await expect.element(notAvailable()).toBeVisible();

  await goToCloudPage(desktopWindowRouter(), LINK_TO_PLANS);

  await expect.element(page.getByRole('heading', { name: NEW_PLANS.name })).toBeInTheDocument();
});

test('a new brain at the address of a deleted one opens when it is chosen on the page that says the old one is gone', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  changeInCloud(cloud, NEW_PLANS, { alias: PLANS.alias });
  await openWindowOnPlans();
  await expect.element(notAvailable()).toBeVisible();

  await switchToTheWorkspaceAt(NEW_PLANS);

  await expect.element(page.getByRole('heading', { name: NEW_PLANS.name })).toBeInTheDocument();
});

test('a refusal also counts for the new address that another window saved', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  const refusal = cloud.hold('brains.get', { only: ({ url }) => url.endsWith(PLANS.brainId) });
  onTestFinished(refusal.release);
  await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();
  await refusal.reached;
  const plans = readRouteBrain('/acme/plans', DESKTOP_CLOUD_SERVER);
  if (plans === null) throw new Error('The brain must be saved at its first address');
  rememberRouteBrain('/acme/roadmap', plans);

  refusal.release();

  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
  expect(savedAddresses()).toEqual([]);
});

test.each([
  [
    'the account read',
    (cloud: SettingsApiFake) => {
      cloud.setBrainRole(PLANS.brainId, 'viewer');
      cloud.failNext('me.get', { status: 500 });
    },
    () => expect.element(pageOf(PLANS)).toHaveAttribute('contenteditable', 'false'),
  ],
  [
    'the look for a shared page',
    (cloud: SettingsApiFake) => {
      cloud.brains.delete(PLANS.brainId);
      cloud.failNext('brains.documents.lookup', { status: 503 });
    },
    () => expect.element(notAvailable()).toBeVisible(),
  ],
])(
  'a check behind the saved page is repeated by itself after %s failed once',
  async (_read, change, settles) => {
    const cloud = await afterPlansWasOpenedHereBefore();
    change(cloud);

    await openWindowOnPlans();

    await expect.element(textOf(PLANS)).toBeVisible();
    await settles();
  },
);

test('a refusal counts although the account could not be read', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  for (let read = 0; read < 10; read += 1) cloud.failNext('me.get', { status: 500 });
  const refusal = cloud.hold('brains.get', { only: ({ url }) => url.endsWith(PLANS.brainId) });
  onTestFinished(refusal.release);
  await openWindowOnPlans();
  await expect.element(textOf(PLANS)).toBeVisible();
  await expect
    .poll(() =>
      queryClient
        .getQueryCache()
        .getAll()
        .some(({ state }) => classifyPublicApiError(state.error).status === 500),
    )
    .toBe(true);

  refusal.release();

  await expect.element(textOf(PLANS)).not.toBeInTheDocument();
  expect(savedAddresses()).not.toContain('/acme/plans');
});

test('one round of answers is enough to refuse a brain that was opened at no page', async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  cloud.brains.delete(PLANS.brainId);
  const answers = Promise.withResolvers<void>();
  let answered = false;
  reachCloudAfter((url) =>
    answered && /\/brains\/(?:plans|[0-9a-f-]+)$/.test(url)
      ? new Promise(() => {})
      : answers.promise,
  );
  await openWindowAt({ kind: 'brain', brain: targetAt(PLANS).brain });
  await expect.element(textOf(PLANS)).toBeVisible();

  answered = true;
  answers.resolve();

  await expect.element(notAvailable()).toBeVisible();
});

test('what was typed without a connection arrives in Cloud once, when the connection is back', async () => {
  await afterPlansWasOpenedHereBefore();
  const comeBack = loseTheConnection();
  await openWindowOnPlans();
  await textOf(PLANS).click();
  await userEvent.keyboard('{End} Typed on a train.');
  await expect
    .element(page.getByText(`${PLANS.text} Typed on a train.`, { exact: true }))
    .toBeVisible();
  expect(textAtCloudOf(PLANS)).not.toContain('Typed on a train.');

  comeBack();

  await expect.poll(() => textAtCloudOf(PLANS), { timeout: 10_000 }).toContain('Typed on a train.');
  expect(textAtCloudOf(PLANS).split('Typed on a train.')).toHaveLength(2);
  expect(textAtCloudOf(PLANS).split(PLANS.text)).toHaveLength(2);
});

test("the saved page of one account isn't shown to another that signs in on the same computer", async () => {
  const cloud = await afterPlansWasOpenedHereBefore();
  const accountId = 'usr_somebody_else';
  cloud.account = { ...SETTINGS_API_ACCOUNT, id: accountId, email: 'else@example.com' };
  cloud.brains.delete(PLANS.brainId);
  const plansShown = watchFor(PLANS);

  await openWindowOnPlans({ accountId });

  await expect.element(notAvailable()).toBeVisible();
  expect(plansShown()).toBe(false);
});
