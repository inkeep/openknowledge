import {
  broadcastAccountSignOutSettled,
  clearSignedOutAccountAt,
} from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { openPage } from '@/test-utils/page-realm.test-helper';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from './brain-role-principal.test-helper';

const brainId = '12345678-1234-4234-8234-123456789012';
const pathname = `/projects/${brainId}/`;
const brainConfig = {
  projectId: brainId,
  projectName: 'Handbook',
  runtimeProfile: 'store-backed',
  collabUrl: `wss://cloud.example.com/projects/${brainId}/collab`,
};

const brainServer: BrainServer = {
  serverInstanceId: 'opening-1',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: true,
    comments: true,
    search: true,
    uploads: true,
    trash: true,
    deleteUndo: true,
    linkGraph: true,
    agentThreads: false,
    skillMoves: false,
  },
  uploadLimits: null,
  trashRetentionDays: null,
  collaborationKeepAlive: null,
  editorOpenByteLimit: null,
};

async function openBrainPage({ desktop = false } = {}) {
  const page = await openPage(pathname);
  if (desktop)
    Object.assign(page.window, {
      okDesktop: { config: { cloudServer: page.window.location.origin } },
    });
  const requestUrl = (input: RequestInfo | URL): string =>
    input instanceof page.window.Request ? input.url : String(input);
  const answers = { accountRead: Promise.resolve() };
  const network = vi.fn(async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    const { pathname: path } = new URL(url, page.window.location.origin);
    const person = brainPrincipalFor('editor', 'account-a');
    if (path.endsWith(`/v1/brains/${brainId}/server`))
      return page.window.Response.json(brainServer);
    if (path === '/v1/me') {
      await answers.accountRead;
      return page.window.Response.json(accountAnswerFor(person));
    }
    if (path === `/v1/brains/${brainId}`)
      return page.window.Response.json(brainAnswerFor(brainId, person));
    if (/\/v1\/(?:workspaces\/[^/]+\/)?brains\/[^/]+\/bootstrap$/.test(url))
      return page.window.Response.json(brainConfig);
    return page.window.Response.json({});
  });
  page.window.fetch = network;
  const scope = await page.load<typeof import('./brain-scope')>('/src/lib/brain-scope.ts');
  scope.initializeBrainScope(scope.brainScopeFromPath(pathname));
  const { installClientFetchWrapper } = await page.load<typeof import('./client-fetch')>(
    '/src/lib/client-fetch.ts',
  );
  const session = await page.load<typeof import('./brain-session-ended')>(
    '/src/lib/brain-session-ended.ts',
  );
  installClientFetchWrapper({ getBrainSessionRevision: session.getBrainSessionRevision });
  const { fetchApiConfig } =
    await page.load<typeof import('./api-config')>('/src/lib/api-config.ts');
  const pageAccount = await page.load<typeof import('./page-account')>('/src/lib/page-account.ts');
  const offlineBootstrap = await page.load<typeof import('./offline-bootstrap')>(
    '/src/lib/offline-bootstrap.ts',
  );
  const { endAccountSession } = await page.load<typeof import('./data/end-account-session')>(
    '/src/lib/data/end-account-session.ts',
  );
  const { accountForgottenCheck } = await page.load<
    typeof import('@/comments/comment-thread-list-cache')
  >('/src/comments/comment-thread-list-cache.ts');
  const { clearBrainBrowserStorage } = await page.load<
    typeof import('./browser-storage/clear-brain')
  >('/src/lib/browser-storage/clear-brain.ts');
  const server = defined(parseCloudServer(page.window.location.origin), 'server');
  const installed = await page.load<typeof import('./data/clients/installed-clients')>(
    '/src/lib/data/clients/installed-clients.ts',
  );
  const web = await page.load<typeof import('./data/clients/web-clients')>(
    '/src/lib/data/clients/web-clients.ts',
  );
  installed.installClients(
    web.createWebClients({
      cloudServer: server,
      onSignedIn: () => {},
    }),
  );
  const brainOf = (accountId: string) => ({
    host: 'cloud' as const,
    account: { server, accountId },
    workspaceId: 'workspace-1',
    brainId: defined(parseCloudBrainId(brainId), 'brain id'),
  });
  const enterBrainAs = (accountId: string) =>
    scope.enterBrain({ brain: brainOf(accountId), name: 'Handbook' });
  const requestedPaths = () =>
    network.mock.calls.map(
      ([input]) => new URL(requestUrl(input), page.window.location.origin).pathname,
    );
  return {
    answers,
    server,
    requestedPaths,
    fetchApiConfig,
    pageAccount,
    offlineBootstrap,
    enterBrainAs,
    endAccountSession,
    accountForgottenCheck,
    forgetDeletedBrain: () => clearBrainBrowserStorage(brainOf('account-a')),
  };
}

function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The test's ${what} does not parse.`);
  return value;
}

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

test.each([
  { from: 'another window', desktop: false, opened: 'again', savedBefore: true },
  { from: 'another window', desktop: true, opened: 'again', savedBefore: true },
  { from: 'another window', desktop: false, opened: 'for the first time', savedBefore: false },
  { from: 'another window', desktop: true, opened: 'for the first time', savedBefore: false },
  { from: "the service's own page", desktop: false, opened: 'again', savedBefore: true },
  {
    from: "the service's own page",
    desktop: false,
    opened: 'for the first time',
    savedBefore: false,
  },
])(
  'a page (desktop: $desktop) still opening a brain $opened saves no offline start when the account signs out in $from',
  async ({ from, desktop, savedBefore }) => {
    const signingOut = await openBrainPage({ desktop });
    signingOut.pageAccount.bindPageAccount('account-a');
    signingOut.enterBrainAs('account-a');
    if (savedBefore) expect(await signingOut.fetchApiConfig()).toMatchObject({ status: 'ok' });
    expect(signingOut.offlineBootstrap.readOfflineBootstrap()?.principal?.id).toBe(
      savedBefore ? 'account-a' : undefined,
    );
    const starting = await openBrainPage({ desktop });
    starting.enterBrainAs('account-a');
    const accountRead = Promise.withResolvers<void>();
    starting.answers.accountRead = accountRead.promise;
    const start = starting.fetchApiConfig();
    await vi.waitFor(() => expect(starting.requestedPaths()).toContain('/v1/me'));
    const toldOfSignOut = starting.accountForgottenCheck({
      server: starting.server,
      accountId: 'account-a',
    });

    if (from === 'another window') await signingOut.endAccountSession();
    else {
      broadcastAccountSignOutSettled(true);
      await clearSignedOutAccountAt(location.origin, 'account-a');
    }
    await vi.waitFor(() => expect(toldOfSignOut()).toBe(true));
    accountRead.resolve();

    expect(await start).toMatchObject({ status: 'ok' });
    await vi.waitFor(() => expect(Object.keys(localStorage)).toEqual([]));
  },
);

test('a page still opening a brain again saves no offline start when another window has deleted the brain', async () => {
  const deleting = await openBrainPage();
  deleting.enterBrainAs('account-a');
  expect(await deleting.fetchApiConfig()).toMatchObject({ status: 'ok' });
  expect(deleting.offlineBootstrap.readOfflineBootstrap()).not.toBeNull();
  const starting = await openBrainPage();
  starting.enterBrainAs('account-a');
  const accountRead = Promise.withResolvers<void>();
  starting.answers.accountRead = accountRead.promise;
  const start = starting.fetchApiConfig();
  await vi.waitFor(() => expect(starting.requestedPaths()).toContain('/v1/me'));

  await deleting.forgetDeletedBrain();
  accountRead.resolve();

  expect(await start).toMatchObject({ status: 'ok' });
  expect(starting.offlineBootstrap.readOfflineBootstrap()).toBeNull();
});
