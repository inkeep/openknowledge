import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  can,
  documentCapabilities,
  readBrainCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  BannerToaster,
  closeBannerToasts,
  settleBannerToasts,
} from '@/components/header-banner-toast.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { readSharedApiConfig } from '@/lib/api-config';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  brainAdmissionAllowed,
  holdBrainAdmission,
  recheckBrainAccess,
} from '@/lib/brain-admission';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  getBrowserBrainPrincipalReply,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, setBrainDataPath, switchBrainScope } from '@/lib/brain-scope';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { cloudWorkspaceListAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { saveOfflineBootstrap } from '@/lib/offline-bootstrap';
import { rememberRouteBrain } from '@/lib/offline-routes';
import { endPageAccountChange, resetPageAccountForTests } from '@/lib/page-account';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability';
import { cloudAccountRef } from '@/lib/storage-scope';
import type { StorageLimitedAction, StorageRefusedLimit } from '@/lib/workspace-storage-refusal';
import { Route as productionBrainRoute } from '@/routes/$workspace/$brain/route';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { filePageAnswer, isFileListRequest } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainAccessBoundary } from './BrainAccessBoundary';
import { checkBrainEntry } from './brain-entry';
import { markPageAsCloudWeb } from './cloud-web-shell.test-helper';
import { presentedBrainAccessAt, useRouteFileAccess } from './file-access';
import type { ShellRouterContext } from './router-context';
import { followCloudConnectionInQueries, installShellClients } from './shell-data';
import { shellBrainPath } from './shell-paths';
import { useBrainAccessRefresh } from './use-brain-access-refresh';

vi.mock('@/App', () => ({
  BrainProviders: () => (
    <>
      <output>Project content</output>
      <textarea aria-label="Page" />
    </>
  ),
}));

const brainId = '11111111-2222-4333-8444-555555555555';
const member = {
  id: brainId,
  workspaceId: '33333333-2222-4333-8444-555555555555',
  workspaceAlias: 'team',
  workspaceName: 'Team',
  workspaceStanding: 'member' as const,
  name: 'Project',
  alias: 'project',
  description: '',
  audience: 'team',
  status: 'ready',
  origin: null,
  url: null,
  collabUrl: null,
  createdAt: '2026-09-01T09:00:00.000Z',
  updatedAt: '2026-10-02T10:30:00.000Z',
};
function memberAnswer(role: 'editor' | 'viewer') {
  return {
    ...member,
    ...brainCapabilities({ kind: 'role', standing: 'member', role, workspaceReadOnly: false }),
  };
}
const refusal = () => Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
let status: number;
let refusalHeaders: HeadersInit | undefined;
let pageIsShared: boolean;
let now: number;
let signedIn: boolean;
let canEdit: boolean;
let fileReads: number;
let fileNames: string[];
let brainReads: number;
let brainAnswer: Principal | Response;
let connected: boolean;
let askedInVain: number;
let memberReadAnswer: (() => Response) | undefined;
let bootstrapDelay: Promise<void> | undefined;
let principalDelay: Promise<void> | undefined;
let principalReads: number;
const root = createRootRoute({ component: Outlet });
const brain = createRoute({
  getParentRoute: () => root,
  path: '/$workspace/$brain',
  beforeLoad: ({ params, location, abortController }) =>
    checkBrainEntry({
      brainPath: shellBrainPath(params.workspace, params.brain),
      preload: false,
      hash: location.hash,
      signal: abortController.signal,
    }),
  component: Content,
});
function Chrome() {
  return <span>{useRouteFileAccess() === null ? 'Project chrome' : 'File chrome'}</span>;
}
function Content(): ReactNode {
  useBrainAccessRefresh();
  const { access } = brain.useRouteContext();
  const params = brain.useParams();
  return access === null ? null : (
    <>
      <Chrome />
      <BrainAccessBoundary
        access={access}
        brainPath={shellBrainPath(params.workspace, params.brain)}
      >
        {(shown) => (
          <output>
            {shown.kind === 'member'
              ? can(readBrainCapabilities(shown.brain.capabilities), 'edit')
                ? 'Editor'
                : 'Viewer'
              : shown.kind}
          </output>
        )}
      </BrainAccessBoundary>
    </>
  );
}
function open() {
  const router = createRouter({
    routeTree: root.addChildren([brain]),
    trailingSlash: 'preserve',
    history: createMemoryHistory({ initialEntries: ['/team/project/#/shared.md'] }),
  });
  renderWithI18n(
    <>
      <BannerToaster />
      <RouterProvider router={router} />
    </>,
  );
  return router;
}

function openCompiledBrain(extra?: ReactNode) {
  const parent = createRootRoute({ component: Outlet });
  const entry = createRoute({
    getParentRoute: () => parent,
    path: '/$workspace/$brain',
    beforeLoad: ({ params, location, abortController }) =>
      checkBrainEntry({
        brainPath: shellBrainPath(params.workspace, params.brain),
        preload: false,
        hash: location.hash,
        signal: abortController.signal,
      }),
    component: productionBrainRoute.options.component,
  });
  const router = createRouter({
    routeTree: parent.addChildren([entry]),
    history: createMemoryHistory({ initialEntries: ['/team/project/#/shared.md'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      {extra}
    </QueryClientProvider>,
  );
}

let cloudWebPage: HTMLMetaElement | undefined;

beforeAll(() => {
  cloudWebPage = markPageAsCloudWeb();
  installShellClients();
});

afterAll(() => {
  cloudWebPage?.remove();
});

beforeEach(() => {
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  status = 200;
  refusalHeaders = undefined;
  pageIsShared = true;
  signedIn = true;
  canEdit = true;
  fileReads = 0;
  fileNames = [];
  brainReads = 0;
  brainAnswer = brainPrincipalFor('editor', 'reader');
  connected = true;
  askedInVain = 0;
  memberReadAnswer = undefined;
  bootstrapDelay = undefined;
  principalDelay = undefined;
  principalReads = 0;
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: '/team/project' });
  routePublicApiRequests(window, async (_scope, input) => {
    if (!connected) {
      askedInVain++;
      throw new TypeError('Failed to fetch');
    }
    const url = new URL(input, location.origin);
    if (url.pathname === '/v1/me')
      return signedIn
        ? Response.json({
            id: 'reader',
            name: 'Reader',
            email: 'reader@example.test',
            image: null,
            imageSource: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            companyDomain: null,
            deactivatedAt: null,
          })
        : Response.json({ code: 'UNAUTHORIZED', message: 'Sign in required' }, { status: 401 });
    if (isFileListRequest(url)) return filePageAnswer([]);
    if (url.pathname.endsWith('/bootstrap')) {
      await bootstrapDelay;
      return Response.json({ projectId: brainId, collabUrl: 'wss://cloud.example/collab' });
    }
    if (url.pathname === `/v1/brains/${brainId}`) {
      principalReads++;
      const answer = brainAnswer;
      if (principalDelay) await principalDelay;
      return answer instanceof Response
        ? answer.clone()
        : Response.json({
            ...member,
            capabilities: answer.capabilities,
          });
    }
    if (
      url.pathname === `/v1/workspaces/${member.workspaceId}` &&
      url.searchParams.get('includeUsage') === 'true'
    ) {
      const storage = { unit: 'bytes', used: 10, limit: 100, status: 'within' };
      return Response.json({
        ...cloudWorkspaceListAnswer([{ workspaceId: member.workspaceId, alias: 'team' }]).items[0],
        usage: {
          documentStorage: storage,
          assetStorage: storage,
          brainCount: { unit: 'count', used: 1, limit: null, status: 'within' },
        },
      });
    }
    if (url.pathname === '/v1/workspaces/team/brains/project/documents/lookup') {
      fileReads++;
      fileNames.push(url.searchParams.get('path') ?? '');
      if (!pageIsShared) return refusal();
      return Response.json({
        kind: 'document',
        id: '22222222-2222-4333-8444-555555555555',
        brainId,
        path: 'shared.md',
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        title: 'Shared',
        documentType: 'markdown',
        size: 12,
        version: '1.4',
        executable: false,
        ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
      });
    }
    brainReads++;
    if (memberReadAnswer) return memberReadAnswer();
    return status === 200
      ? Response.json({
          ...memberAnswer(canEdit ? 'editor' : 'viewer'),
          brainId: url.pathname.includes('/brains/other')
            ? 'aaaaaaaa-2222-4333-8444-555555555555'
            : brainId,
        })
      : status === 404
        ? refusal()
        : new Response(null, { status, headers: refusalHeaders });
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeBannerToasts();
  localStorage.clear();
  queryClient.clear();
  endPageAccountChange();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
});
test('focus and reconnection apply permission changes and move between member and file views', async () => {
  const router = open();
  await screen.findByText('Editor');
  canEdit = false;
  now += 10_001;
  act(() => window.dispatchEvent(new Event('focus')));
  await screen.findByText('Viewer');
  status = 404;
  now += 10_001;
  act(() => window.dispatchEvent(new Event('online')));
  await screen.findByText('file');
  const readsBeforeRecheck = fileReads;
  await act(() => recheckBrainAccess());
  expect(fileReads).toBe(readsBeforeRecheck + 1);
  await waitFor(() => expect(brainAdmissionAllowed()).toBe(true));
  expect(screen.getByText('file')).toBeTruthy();
  status = 200;
  canEdit = true;
  now += 10_001;
  act(() => window.dispatchEvent(new Event('focus')));
  await screen.findByText('Editor');
  expect(router.state.location.pathname).toBe('/team/project/');
  expect(router.state.location.hash).toBe('/shared.md');
});
test.each(['bootstrap', 'the replacement permission request'])(
  'a downgrade during %s keeps the viewer access the recheck confirmed',
  async (pending) => {
    const bootstrap = Promise.withResolvers<void>();
    const permissions = Promise.withResolvers<void>();
    bootstrapDelay = bootstrap.promise;
    open();
    await screen.findByText('Editor');
    const opening = readSharedApiConfig();
    try {
      await waitFor(() => expect(principalReads).toBe(1));
      if (pending === 'the replacement permission request') {
        await act(() => recheckBrainAccess());
        principalDelay = permissions.promise;
        bootstrap.resolve();
        await waitFor(() => expect(principalReads).toBe(2));
      }
      canEdit = false;
      brainAnswer = brainPrincipalFor('viewer', 'reader');
      await act(() => recheckBrainAccess());
      await screen.findByText('Viewer');
    } finally {
      bootstrap.resolve();
      permissions.resolve();
    }
    expect((await opening).status).toBe('ok');
    expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false });
  },
);
test('a recheck re-reads the brain at the account root and binds the role and capabilities it answers', async () => {
  open();
  await screen.findByText('Editor');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'reader'));
  expect(getBrowserBrainAccess()).toEqual({ canEdit: true, canComment: true });

  canEdit = false;
  brainAnswer = brainPrincipalInReadOnlyWorkspace('editor', 'reader');
  await act(() => recheckBrainAccess('authorization-changed'));

  await screen.findByText('Viewer');
  await waitFor(() =>
    expect(getBrowserBrainAccess()).toEqual({ canEdit: false, canComment: false }),
  );
  expect(getBrowserBrainPrincipalReply()).toEqual(
    brainPrincipalInReadOnlyWorkspace('editor', 'reader'),
  );
});
test.each([401, 503])(
  'a transient %i refusal never admits a file view and a retry restores the member',
  async (refusalStatus) => {
    open();
    await screen.findByText('Editor');
    status = refusalStatus;
    await act(() => recheckBrainAccess());
    await settleBannerToasts();
    expect(screen.getByText('Editor')).toBeTruthy();
    expect(brainAdmissionAllowed()).toBe(true);
    status = 200;
    await act(() => recheckBrainAccess());
    await screen.findByText('Editor');
    expect(brainAdmissionAllowed()).toBe(true);
  },
);
test('reclassification releases an admission hold even if permissions are unchanged', async () => {
  open();
  await screen.findByText('Editor');
  act(() => holdBrainAdmission());
  await waitFor(() => expect(brainAdmissionAllowed()).toBe(true));
  expect(screen.getByText('Editor')).toBeTruthy();
});
test('the compiled brain route resumes collaboration after an unchanged access recheck', async () => {
  openCompiledBrain();
  await screen.findByText('Project content');
  act(() => holdBrainAdmission());
  await waitFor(() => expect(brainAdmissionAllowed()).toBe(true));
  expect(screen.getByText('Project content')).toBeTruthy();
});
function openedBeforeOnThisDevice(): void {
  const savedId = parseCloudBrainId(brainId);
  if (savedId === undefined) throw new Error('the project id is not a Cloud brain id');
  const saved = {
    host: 'cloud',
    account: cloudAccountRef('reader'),
    workspaceId: member.workspaceId,
    brainId: savedId,
  } as const;
  enterBrain({ brain: saved, name: member.name });
  saveOfflineBootstrap(
    { projectId: brainId, projectName: member.name },
    brainPrincipalFor('editor', 'reader'),
  );
  rememberRouteBrain('/team/project', saved);
  switchBrainScope({ brainPath: '/team/project' });
}
describe('a page opened without a connection', () => {
  let networkJoined: boolean;
  const writing = () => page.getByRole('textbox', { name: 'Page' });
  const answeredAs = () => presentedBrainAccessAt('/team/project')?.kind;

  beforeEach(() => {
    openedBeforeOnThisDevice();
    connected = false;
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => networkJoined);
    networkJoined = false;
    window.dispatchEvent(new Event('offline'));
    followCloudConnectionInQueries();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    joinNetwork();
    vi.useRealTimers();
  });

  function joinNetwork(): void {
    networkJoined = true;
    window.dispatchEvent(new Event('online'));
  }
  function connectionReturns(): void {
    connected = true;
    joinNetwork();
  }

  async function theCheckItStarted(): Promise<void> {
    let ended = false;
    void recheckBrainAccess().finally(() => {
      ended = true;
    });
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 10_000 });
  }

  async function connectsWithoutAnotherEvent(): Promise<void> {
    await vi.waitFor(
      async () => {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(answeredAs()).toBe('member');
      },
      { timeout: 10_000 },
    );
    expect(brainAdmissionAllowed()).toBe(true);
  }

  test('lets someone type on when the connection comes back', async () => {
    openCompiledBrain();
    await writing().click();
    await userEvent.keyboard('Typed without a connection');

    connectionReturns();
    await vi.waitFor(() => expect(answeredAs()).toBe('member'));
    await userEvent.keyboard(' and with one');

    await expect.element(writing()).toHaveValue('Typed without a connection and with one');
  });

  test('connects when the connection came back before the page was up', async () => {
    await checkBrainEntry({
      brainPath: '/team/project',
      preload: false,
      hash: '/shared.md',
      signal: new AbortController().signal,
    });
    connectionReturns();
    openCompiledBrain();
    await expect.element(writing()).toBeVisible();

    await connectsWithoutAnotherEvent();
  });

  test.each(['cannot be reached yet', 'first answers with an error'])(
    'stays, and connects by itself, when the network is back and Cloud %s',
    async (trouble) => {
      openCompiledBrain();
      await writing().click();
      await userEvent.keyboard('Typed without a connection');
      askedInVain = 0;
      status = 500;
      if (trouble === 'cannot be reached yet') joinNetwork();
      else connectionReturns();
      await theCheckItStarted();
      expect(askedInVain + brainReads).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(15_000);
      await userEvent.keyboard(' and in between');
      status = 200;
      connected = true;

      await connectsWithoutAnotherEvent();
      await expect.element(writing()).toHaveValue('Typed without a connection and in between');
    },
  );

  test('connects by itself once the sign-in page of a network no longer answers for Cloud', async () => {
    openCompiledBrain();
    await writing().click();
    await userEvent.keyboard('Typed without a connection');
    memberReadAnswer = () => new Response('<h1>Network sign in</h1>');
    connectionReturns();
    await theCheckItStarted();
    expect(brainReads).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    memberReadAnswer = undefined;

    await connectsWithoutAnotherEvent();
    await expect.element(writing()).toHaveValue('Typed without a connection');
  });

  test('keeps the page and waits to be asked again after an answer of Cloud that it cannot read', async () => {
    openCompiledBrain();
    await writing().click();
    await userEvent.keyboard('Typed without a connection');
    memberReadAnswer = () => Response.json({ ...memberAnswer('editor'), createdAt: 42 });
    connectionReturns();
    await theCheckItStarted();
    expect(brainReads).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(brainReads).toBe(1);
    await expect.element(writing()).toHaveValue('Typed without a connection');

    memberReadAnswer = undefined;
    await recheckBrainAccess();
    await vi.waitFor(() => expect(answeredAs()).toBe('member'));
  });

  test('connects within seconds when Cloud can be reached just after the network is back, however long it was gone', async () => {
    openCompiledBrain();
    await expect.element(writing()).toBeVisible();
    await vi.advanceTimersByTimeAsync(50_000);
    askedInVain = 0;
    joinNetwork();
    await vi.waitFor(() => expect(askedInVain).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(1_000);
    connected = true;

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(answeredAs()).toBe('member'));
  });

  test('connects when the browser never says that the network is back', async () => {
    openCompiledBrain();
    await expect.element(writing()).toBeVisible();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(answeredAs()).toBe('saved');
    networkJoined = true;
    connected = true;

    await connectsWithoutAnotherEvent();
  });
});
describe('a brain that Cloud is too busy to open', () => {
  const notice = () => page.getByText("Can't reach the cloud. Retrying automatically.");
  const content = () => page.getByText('Project content');

  function answerTooBusy(retryAfter: string) {
    status = 503;
    refusalHeaders = { 'retry-after': retryAfter };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('says that the app goes on trying, and opens by itself', async () => {
    answerTooBusy('1');
    openCompiledBrain(<BaseToaster />);
    await expect.element(notice()).toBeVisible();
    await expect.element(page.getByText("Couldn't open this brain")).not.toBeInTheDocument();
    status = 200;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect.element(content()).toBeVisible();
  });

  test('is not asked before the time Cloud named, and opens at once after Try again', async () => {
    answerTooBusy('60');
    openCompiledBrain(<BaseToaster />);
    await expect.element(notice()).toBeVisible();
    const readsSoFar = brainReads;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(brainReads).toBe(readsSoFar);
    status = 200;
    act(() => screen.getByRole('button', { name: 'Try again' }).click());
    await expect.element(content()).toBeVisible();
  });

  test('opens by itself also when Cloud had refused it just before', async () => {
    status = 404;
    pageIsShared = false;
    openCompiledBrain(<BaseToaster />);
    await expect
      .element(page.getByRole('heading', { name: "This page isn't available" }))
      .toBeVisible();
    answerTooBusy('1');
    await act(() => recheckBrainAccess());
    await expect.element(notice()).toBeVisible();
    status = 200;
    await vi.advanceTimersByTimeAsync(5_000);
    await expect.element(content()).toBeVisible();
  });

  test('shows a required update instead', async () => {
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
    onTestFinished(resetAppUpdateRequiredForTests);
    answerTooBusy('60');
    openCompiledBrain(<BaseToaster />);
    await expect.element(page.getByTestId('app-update-required-banner')).toBeVisible();
    await expect.element(notice()).not.toBeInTheDocument();
  });
});
test('a file-only reader at a ~/ page path enters that file through the compiled brain route', async () => {
  status = 404;
  const parent = createRootRouteWithContext<ShellRouterContext>()({ component: Outlet });
  const entry = createRoute({
    getParentRoute: () => parent,
    path: '/$workspace/$brain',
    beforeLoad: productionBrainRoute.options.beforeLoad,
    component: () => <output>{entry.useRouteContext().access?.kind}</output>,
  });
  const page = createRoute({ getParentRoute: () => entry, path: '~/$' });
  const router = createRouter({
    routeTree: parent.addChildren([entry.addChildren([page])]),
    context: { clients: clients() },
    trailingSlash: 'preserve',
    history: createMemoryHistory({ initialEntries: ['/team/project/~/shared.md'] }),
  });
  renderWithI18n(<RouterProvider router={router} />);
  await screen.findByText('file');
  expect(fileNames).toEqual(['shared.md']);
});
test('an expired account saves the open brain before leaving through account login', async () => {
  const saved = Promise.withResolvers<void>();
  const stop = registerBrainSessionRecovery({ save: () => saved.promise, resume: () => {} });
  const navigations = recordDocumentNavigations();
  try {
    open();
    await screen.findByText('Editor');
    signedIn = false;
    await act(() => recheckBrainAccess());
    expect(navigations.urls()).toHaveLength(0);
    expect(screen.getByText('Editor')).toBeTruthy();
    await act(async () => saved.resolve());
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(new URL(navigations.urls()[0] ?? '').pathname).toBe('/login');
  } finally {
    stop();
  }
});

test('focus respects freshness while connectivity always reclassifies', async () => {
  open();
  await screen.findByText('Editor');
  canEdit = false;
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(screen.getByText('Editor')).toBeTruthy();
  await act(async () => window.dispatchEvent(new Event('online')));
  await screen.findByText('Viewer');
  status = 404;
  now += 10_001;
  act(() => window.dispatchEvent(new Event('online')));
  await screen.findByText('file');
});

describe('out-of-storage notice on tab return', () => {
  const notice = 'This workspace is out of storage';
  const elapsedPastEntryFreshness = 10_001;

  function expectNoticeActive() {
    expect(shownNotices().map((card) => card.title)).toEqual([notice]);
    expect(screen.getByText(notice)).toBeVisible();
  }

  async function openWithRefusal(action: StorageLimitedAction, limit: StorageRefusedLimit) {
    const blocked = brainPrincipalOverStorageLimit('editor', limit, 'reader');
    brainAnswer = blocked;
    setBrowserBrainId(brainId);
    setBrainDataPath(brainId);
    bindBrowserBrainPrincipal(blocked);
    openCompiledBrain(<BaseToaster />);
    await screen.findByText('Project content');

    act(() => expect(refuseOverStorageLimit([action])).toBe(true));
    await screen.findByText(notice);
    expectNoticeActive();
    await waitFor(() => {
      const replied = getBrowserBrainPrincipalReply();
      expect(replied).toEqual(blocked);
      expect(replied).not.toBe(blocked);
    });
  }

  async function returnToBrain(answer: Principal | Response, elapsedMs: number) {
    await act(async () => {
      window.dispatchEvent(new Event('blur'));
      brainAnswer = answer;
      now += elapsedMs;
      expect(document.visibilityState).toBe('visible');
      window.dispatchEvent(new Event('focus'));
    });
  }

  afterEach(async () => {
    act(() => switchBrainScope({ brainPath: null }));
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  test.each([
    ['a quick return for page creation', 'createDocuments', 'documentStorage', 0],
    [
      'a due return for page creation',
      'createDocuments',
      'documentStorage',
      elapsedPastEntryFreshness,
    ],
    ['a due return for asset upload', 'upload', 'assetStorage', elapsedPastEntryFreshness],
  ] as const)('clears after %s when there is room', async (_scenario, action, limit, elapsed) => {
    await openWithRefusal(action, limit);
    const available = brainPrincipalFor('editor', 'reader');

    await returnToBrain(available, elapsed);

    if (elapsed > 0)
      await waitFor(() => expect(getBrowserBrainPrincipalReply()).toEqual(available));
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  test('stays visible when the returned access still refuses the action', async () => {
    await openWithRefusal('upload', 'assetStorage');
    const prior = getBrowserBrainPrincipalReply();
    const stillBlocked = brainPrincipalOverStorageLimit('editor', 'assetStorage', 'reader');

    await returnToBrain(stillBlocked, elapsedPastEntryFreshness);

    await waitFor(() => {
      const replied = getBrowserBrainPrincipalReply();
      expect(replied).toEqual(stillBlocked);
      expect(replied).not.toBe(prior);
    });
    expectNoticeActive();
  });

  test('clears when storage and a role change both block the upload, leaving the role refusal', async () => {
    await openWithRefusal('upload', 'assetStorage');
    const viewer = brainPrincipalOverStorageLimit('viewer', 'assetStorage', 'reader');
    expect(readBrainCapabilities(viewer.capabilities).upload.reasons).toEqual([
      'insufficient_role',
      'storage_limit_reached',
    ]);

    await returnToBrain(viewer, elapsedPastEntryFreshness);

    await waitFor(() =>
      expect(getBrowserBrainPrincipalReply()).toMatchObject({
        id: 'reader',
        capabilities: viewer.capabilities,
      }),
    );
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
    expect(shownNotices()).toEqual([]);
  });

  test('stays visible when the access read on return fails', async () => {
    await openWithRefusal('createDocuments', 'documentStorage');
    const warned = vi.spyOn(console, 'warn');

    await returnToBrain(new Response(null, { status: 503 }), elapsedPastEntryFreshness);

    await waitFor(() =>
      expect(warned).toHaveBeenCalledWith(
        '[brain-access] could not re-read brain access',
        expect.anything(),
      ),
    );
    expectNoticeActive();
  });
});

test('a failed recheck does not delay a passive return or reconnection', async () => {
  open();
  await screen.findByText('Editor');
  status = 503;
  await act(() => recheckBrainAccess());
  await settleBannerToasts();
  status = 200;
  canEdit = false;
  act(() => window.dispatchEvent(new Event('focus')));
  expect(await screen.findByText('Viewer')).toBeTruthy();
  canEdit = true;
  act(() => window.dispatchEvent(new Event('online')));
  await screen.findByText('Editor');
});

test('a kept file view keeps file-only shell chrome during a failed recheck', async () => {
  status = 404;
  open();
  await screen.findByText('file');
  await screen.findByText('File chrome');
  status = 503;
  await act(() => recheckBrainAccess());
  await settleBannerToasts();
  expect(screen.getByText('File chrome')).toBeTruthy();
  expect(screen.queryByText('Project chrome')).toBeNull();
});

test('router switches with mixed roles are fresh entry and an unavailable destination never shows the previous brain', async () => {
  const router = open();
  await screen.findByText('Editor');
  canEdit = false;
  await act(() =>
    router.navigate({
      to: '/$workspace/$brain',
      params: { workspace: 'team', brain: 'other' },
    }),
  );
  expect(router.state.location.pathname).toBe('/team/other');
  expect(await screen.findByText('Viewer')).toBeTruthy();
  await settleBannerToasts();
  expect(screen.queryByText(/Your brain access changed/)).toBeNull();
  canEdit = true;
  await act(() =>
    router.navigate({
      to: '/$workspace/$brain',
      params: { workspace: 'team', brain: 'project' },
    }),
  );
  await screen.findByText('Editor');
  status = 503;
  await act(() =>
    router.navigate({
      to: '/$workspace/$brain',
      params: { workspace: 'team', brain: 'other' },
    }),
  );
  expect(router.state.location.pathname).toBe('/team/other');
  expect(await screen.findByText('unavailable')).toBeTruthy();
  await settleBannerToasts();
  expect(screen.queryByText('Editor')).toBeNull();
});
