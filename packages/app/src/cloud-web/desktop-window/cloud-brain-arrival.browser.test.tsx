import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { brainKey, parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities, type PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { subscribeToOpenAgentChatRequests } from '@/comments/open-agent-chat';
import { openBrainWindow } from '@/components/brain-window.test-helper';
import { hydrateEditorWorkspace, NO_RECORDED_TAB_IDS } from '@/editor/editor-panes';
import {
  assetTabId,
  createEditorTabSessionState,
  docTabId,
  editorTabSessionItem,
  writeEditorTabSession,
} from '@/editor/editor-tabs';
import {
  pageListRefreshInFlightAttempt,
  subscribePageListRefreshes,
} from '@/editor/page-list-cache';
import { ProviderPool } from '@/editor/provider-pool';
import { pushRoute } from '@/lib/app-route';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { cloudWorkspaceListAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { clients } from '@/lib/data/clients/installed-clients';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { reconnectQueries } from '@/lib/data/reconnect-queries.test-helper';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { answerAsAnEmptyCloudBrain } from '@/lib/desktop-cloud-host.test-helper';
import { pageExtensionOf } from '@/lib/listed-entry';
import { recheckReleaseFloorAfterUnreadableAnswer } from '@/lib/release-floor-recheck';
import { documentItem, filesAnswer } from '@/test-utils/file-items.test-helper';
import { withCleanup } from '../../../tests/with-cleanup.test-helper';
import { closeBrainSettings, openBrainSettingsSection } from '../brain-settings-navigation';
import { type NavigationOrder, openShellPage, takePlaceInNavigationOrder } from '../brain-switch';
import type { ShellRouter } from '../router';
import { shellQueries } from '../shell-data';
import { BRAIN_INVITATION, INVITATION_TO_NORTHWIND } from '../workspace-join.test-helper';
import {
  answerDesktopAccount,
  cloudBrainPageUnreachable,
  DESKTOP_CLOUD_SERVER,
  type DesktopWindowOptions,
  openDesktopWindow,
} from './desktop-window.test-helper';
import { desktopWindowRouter } from './window-router';
import { goToWindowTarget } from './window-targets';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const TEAM_PLANS = {
  host: 'cloud',
  server: DESKTOP_CLOUD_SERVER,
  brainId: issued(parseCloudBrainId(BRAIN_ID)),
} as const;
const AT_TEAM_PLANS = `/cloud_brain/${BRAIN_ID}`;

let releaseHeldWork: (() => Promise<void>) | undefined;

afterEach(async () => {
  try {
    await releaseHeldWork?.();
  } finally {
    releaseHeldWork = undefined;
    cleanup();
    queryClient.clear();
  }
});

function signedInThisComputer(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: 'usr_ada',
    email: null,
    saved: true,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  cloudBrainPageUnreachable(endpoint);
}

function frameReadsUnanswered(endpoint: LocalEndpointStandIn): void {
  for (const operation of [
    'me.get',
    'workspaces.list',
    'brains.list',
    'me.sharedDocuments.list',
    'me.invitations.list',
  ] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
}

function cloudCallsThrough(endpoint: LocalEndpointStandIn): readonly string[] {
  return endpoint.requests
    .filter((request) => !request.url.pathname.startsWith('/v1/local/'))
    .map((request) => `${request.method} ${request.url.pathname}`);
}

function onPage(heading: HTMLElement) {
  const page = heading.closest<HTMLElement>('[data-slot="empty"]');
  if (page === null) throw new Error('The heading is not on a page state.');
  return within(page);
}

function refused(): Response {
  const envelope = publicApiErrorEnvelope('NOT_FOUND', 'Project not found');
  return new Response(envelope.body, { status: envelope.status, headers: envelope.headers });
}

test('a window opened for a Cloud brain this account cannot open shows that the brain is not available, and keeps the brain as its place', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', refused);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', {
    name: "This brain isn't available",
  });
  await expect.poll(() => document.activeElement).toBe(heading);
  expect(
    screen.getByText('It may have been moved or deleted, or you may not have access to it.'),
  ).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Go to Home' })).toBeTruthy();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
});

test('a window opened for a Cloud brain logs how long finding the brain took and what it found', async () => {
  retryReadsAtOnce();
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', refused);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "This brain isn't available" });
  const arrivals = info.mock.calls.filter(([line]) => String(line).startsWith('[cloud-arrival]'));
  expect(arrivals).toEqual([[expect.stringContaining('[cloud-arrival] refused after ')]]);
  expect(arrivals[0]?.[0]).toContain('(account ');
  expect(arrivals[0]?.[0]).toMatch(/at \d+ms after the page loaded$/);
});

test('a window that cannot say who is signed in logs why the account read failed', async () => {
  retryReadsAtOnce();
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  const arrivals = info.mock.calls.filter(([line]) => String(line).startsWith('[cloud-arrival]'));
  expect(arrivals).toEqual([
    [
      expect.stringContaining(
        '[cloud-arrival] cannot-say (TypeError: Failed to fetch (cloud_unreachable)) after ',
      ),
    ],
  ]);
});

test('a target naming a page of a Cloud brain this account cannot open says the page is not available', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: TEAM_PLANS,
      destination: { kind: 'doc', path: storedDocumentPath('plans/q4 review.md') },
    },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', refused);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  expect(await screen.findByRole('heading', { name: "This page isn't available" })).toBeTruthy();
  expect(
    screen.getByText('It may have been moved or deleted, or you may not have access to it.'),
  ).toBeTruthy();
});

const INVITATION_HERE = {
  ...BRAIN_INVITATION,
  brainId: BRAIN_ID,
  email: SETTINGS_API_ACCOUNT.email,
};

const FILE_INVITATION_HERE = {
  kind: 'document',
  id: 'finv-q4-review',
  documentId: '3f6b8d21-9c4e-4a7b-b2d5-1e8f0c6a9d34',
  email: SETTINGS_API_ACCOUNT.email,
  role: 'viewer',
  status: 'pending',
  acceptedByYou: false,
  workspaceId: BRAIN_INVITATION.workspaceId,
  workspaceAlias: BRAIN_INVITATION.workspaceAlias,
  workspaceName: BRAIN_INVITATION.workspaceName,
  brainId: BRAIN_ID,
  brainAlias: 'team-plans',
  invitedBy: BRAIN_INVITATION.invitedBy,
  documentTitle: 'q4 review',
  path: storedDocumentPath('plans/q4 review.md'),
  createdAt: BRAIN_INVITATION.createdAt,
  expiresAt: BRAIN_INVITATION.expiresAt,
} as const;

const WORKSPACE_INVITATION_HERE = {
  ...INVITATION_TO_NORTHWIND,
  brains: [{ brainId: BRAIN_ID, role: 'editor' as const, name: 'Team plans' }],
};

type Received = PublicApiOutputs['me']['invitations']['list']['items'][number];

async function openRefusedBrain(
  invitations: readonly Received[],
  path?: string,
  start: Pick<DesktopWindowOptions, 'startAddress' | 'startTarget'> = {
    startTarget: {
      kind: 'brain',
      brain: TEAM_PLANS,
      ...(path === undefined
        ? {}
        : { destination: { kind: 'doc', path: storedDocumentPath(path) } as const }),
    },
  },
) {
  retryReadsAtOnce();
  return openDesktopWindow({
    windowKind: 'main',
    ...start,
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      cloudBrainPageUnreachable(endpoint);
      endpoint.answerCloud('brains.get', refused);
      endpoint.answerCloud('workspaces.brains.get', refused);
      endpoint.answerCloud('me.invitations.list', ({ url }) => ({
        items: invitations.filter((item) => item.kind === new URL(url).searchParams.get('kind')),
        nextCursor: null,
      }));
      endpoint.answerCloud('me.invitations.accept', refused);
      endpoint.answerCloud('me.settings.get', () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });
}

function acceptsThrough({ endpoint }: { readonly endpoint: LocalEndpointStandIn }) {
  return cloudCallsThrough(endpoint).filter((call) => call.endsWith('/accept'));
}

test.each([
  ['its ID', undefined],
  ['its address', { startAddress: '/northwind/handbook/' }],
])(
  'a brain this account was invited to again, opened by %s, offers the invitation and opens it in the browser',
  async (_by, start) => {
    const other = {
      ...INVITATION_HERE,
      id: 'inv-other',
      brainId: BRAIN_INVITATION.brainId,
      brainAlias: 'other',
    };
    const window = await openRefusedBrain([other, INVITATION_HERE], undefined, start);
    const invitation = `${DESKTOP_CLOUD_SERVER}/invitations/${INVITATION_HERE.id}`;

    const review = await screen.findByRole('link', { name: 'Review' });
    expect(review).toHaveAttribute('href', invitation);
    expect(screen.queryByRole('heading', { name: "This brain isn't available" })).toBeNull();
    await page.elementLocator(review).click();

    expect(window.bridge.requests.openExternal).toEqual([invitation]);
    expect(acceptsThrough(window)).toEqual([]);
  },
);

test('a brain opened by its ID shows itself when the person returns after accepting its invitation in the browser', async () => {
  const window = await openRefusedBrain([INVITATION_HERE]);
  await screen.findByRole('link', { name: 'Review' });
  teamPlansReadable(window.endpoint);
  globalThis.window.dispatchEvent(new Event('focus'));

  await window.shownAt('/acme/team-plans/');
});

test('a brain that a pending workspace invitation includes offers to join that workspace', async () => {
  await openRefusedBrain([WORKSPACE_INVITATION_HERE]);

  expect(await screen.findByRole('button', { name: 'Join Northwind' })).toBeVisible();
});

test('a pending workspace invitation that includes only another brain is not offered for this one', async () => {
  const [included] = WORKSPACE_INVITATION_HERE.brains;
  await openRefusedBrain([
    {
      ...WORKSPACE_INVITATION_HERE,
      brains: [{ ...included, brainId: BRAIN_INVITATION.brainId }],
    },
  ]);

  await screen.findByRole('heading', { name: "This brain isn't available" });
  expect(screen.queryByRole('button', { name: 'Join Northwind' })).toBeNull();
});

test('a page opened by the ID of its brain accepts only the invitation to that page', async () => {
  const opened = await openRefusedBrain([FILE_INVITATION_HERE], 'plans/q4 review.md');
  await expect
    .poll(() => acceptsThrough(opened))
    .toEqual([`POST /v1/me/invitations/${FILE_INVITATION_HERE.id}/accept`]);
});

test.each([undefined, 'plans/other.md'])(
  'a page invitation is not accepted for its brain at the page %s',
  async (path) => {
    const window = await openRefusedBrain([FILE_INVITATION_HERE], path);

    await screen.findByRole('heading', {
      name: path === undefined ? "This brain isn't available" : "This page isn't available",
    });
    expect(acceptsThrough(window)).toEqual([]);
  },
);

test('a Cloud brain on another Cloud server is not available, and the window asks no Cloud about it', async () => {
  retryReadsAtOnce();
  const elsewhere = {
    ...TEAM_PLANS,
    server: issued(parseCloudServer('https://other-cloud.example')),
  } as const;
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: elsewhere },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  expect(await screen.findByRole('heading', { name: "This brain isn't available" })).toBeTruthy();
  expect(cloudCallsThrough(window.endpoint)).not.toContain(`GET /v1/brains/${BRAIN_ID}`);
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: elsewhere }, toasts: null });
});

test('when the Cloud cannot be reached the window says it could not open the brain, and keeps the brain as its place', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', { name: "Couldn't open this brain" });
  expect(onPage(heading).getByRole('button', { name: 'Try again' })).toBeTruthy();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
  const report = onPage(heading).getByRole('button', { name: /Report a (bug|problem)/ });
  await page.elementLocator(report).click();
  const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
  expect(within(dialog).getByRole('button', { name: 'Create report' })).toBeVisible();
  expect(report.textContent).toBe('Report a bug');
});

test('a brain whose access is still being applied says so, not that the connection failed', async () => {
  retryReadsAtOnce();
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', () =>
        Response.json(
          {
            code: 'MEMBERSHIP_PENDING',
            message: 'A permission change is still being applied. Try again in a moment.',
          },
          { status: 503, headers: { 'retry-after': '2' } },
        ),
      );
    },
  });

  const heading = await screen.findByRole('heading', { name: "Couldn't open this brain" });
  expect(
    onPage(heading).getByText('A permission change is still being applied. Try again in a moment.'),
  ).toBeVisible();
  expect(onPage(heading).queryByText('Check your connection and try again.')).toBeNull();
  expect(onPage(heading).getByRole('button', { name: 'Try again' })).toBeVisible();
});

const retryNotice = () =>
  page.getByRole('dialog', { name: "Can't reach the cloud. Retrying automatically." });

function tooBusyToOpenTheBrain(endpoint: LocalEndpointStandIn): void {
  signedInThisComputer(endpoint);
  frameReadsUnanswered(endpoint);
  endpoint.answerCloud('brains.get', () =>
    Response.json(
      { code: 'SERVICE_UNAVAILABLE', message: 'Busy' },
      { status: 503, headers: { 'retry-after': '60' } },
    ),
  );
}

test.for([
  {
    asks: 'after Try again',
    ask: () => retryNotice().getByRole('button', { name: 'Try again' }).click(),
  },
  {
    asks: 'when the connection is back',
    ask: reconnectQueries,
  },
])(
  'a window whose brain the Cloud is too busy to open says that it goes on trying, and asks at once $asks',
  async ({ ask }) => {
    retryReadsAtOnce();
    const window = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'brain', brain: TEAM_PLANS },
      prepare: tooBusyToOpenTheBrain,
    });
    await window.shownAt(AT_TEAM_PLANS);
    await expect.element(retryNotice()).toBeVisible();
    await expect
      .element(page.getByRole('heading', { name: "Couldn't open this brain" }))
      .not.toBeInTheDocument();

    window.endpoint.answerCloud('brains.get', refused);
    await ask();

    await expect
      .element(page.getByRole('heading', { name: "This brain isn't available" }))
      .toBeVisible();
    await expect.element(retryNotice()).not.toBeInTheDocument();
  },
);

test.each(['main', 'note'] as const)(
  'while the Cloud is too busy to open the brain, a %s window offers a required update once',
  async (windowKind) => {
    retryReadsAtOnce();
    reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined });
    onTestFinished(resetAppUpdateRequiredForTests);
    const window = await openDesktopWindow({
      windowKind,
      startTarget: { kind: 'brain', brain: TEAM_PLANS },
      prepare: tooBusyToOpenTheBrain,
    });
    await window.shownAt(AT_TEAM_PLANS);
    await expect
      .poll(() => document.querySelector('[data-slot="project-skeleton"]'))
      .not.toBeNull();

    await expect.element(page.getByTestId('app-update-required-banner')).toBeVisible();
    await expect.element(retryNotice()).not.toBeInTheDocument();
  },
);

test('a window opened for a Cloud brain while the Cloud cannot be reached keeps looking for the brain by itself until the Cloud answers', async () => {
  retryReadsAtOnce();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  const failedArrivals = () =>
    info.mock.calls.filter(([line]) => String(line).startsWith('[cloud-arrival] unreachable'))
      .length;
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      endpoint.answerCloud('brains.get', () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });
  await expect
    .element(page.getByRole('heading', { name: "Couldn't open this brain" }))
    .toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect.poll(failedArrivals).toBe(2);

  window.endpoint.answerCloud('brains.get', refused);
  await vi.advanceTimersByTimeAsync(4_000);

  await expect
    .element(page.getByRole('heading', { name: "This brain isn't available" }))
    .toBeVisible();
});

test.each(['main', 'note'] as const)(
  'when the first brain read is unreadable and this build is under the release floor, a %s window offers the update once',
  async (windowKind) => {
    retryReadsAtOnce();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const verdict = Promise.withResolvers<void>();
    const floorReads: string[] = [];
    onTestFinished(async () => {
      verdict.resolve();
      if (floorReads.length > 0) await recheckReleaseFloorAfterUnreadableAnswer();
      resetAppUpdateRequiredForTests();
      warn.mockRestore();
    });
    const window = await openDesktopWindow({
      windowKind,
      startTarget: { kind: 'brain', brain: TEAM_PLANS },
      prepare: (endpoint) => {
        signedInThisComputer(endpoint);
        frameReadsUnanswered(endpoint);
        endpoint.answerCloud('brains.get', () => Response.json({ id: BRAIN_ID, createdAt: 42 }));
        endpoint.answerLocal('cloudRelease.get', async () => {
          floorReads.push('read');
          await verdict.promise;
          return { kind: 'outdated', appVersion: '1.0.0-beta.10', minAppVersion: '1.0.0-beta.11' };
        });
      },
    });

    await window.shownAt(AT_TEAM_PLANS);
    await screen.findByRole('heading', { name: "Couldn't open this brain" });
    expect(screen.queryByTestId('app-update-required-banner')).toBeNull();
    await expect.poll(() => floorReads.length).toBeGreaterThan(0);
    verdict.resolve();
    const banner = await screen.findByTestId('app-update-required-banner');
    expect(banner.textContent).toContain("This version can't save to the cloud anymore.");
  },
);

test('when this computer cannot say who is signed in the window says the account could not be loaded, never that it is signed out', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  const heading = await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  expect(onPage(heading).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByText("You're signed out")).toBeNull();
  await expect
    .poll(() => window.bridge.requests.reports.at(-1))
    .toEqual({ view: { kind: 'signed-out-cloud-brain', brain: TEAM_PLANS }, toasts: null });
});

test('a brain that could not read the account opens when the account read later answers', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      frameReadsUnanswered(endpoint);
    },
  });

  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  endpointAnswerReadableAccount(window.endpoint);
  await expect
    .poll(() => window.endpoint.connections.some(({ state }) => state === 'open'))
    .toBe(true);
  window.endpoint.sendEvent('account');
  await window.shownAt('/acme/team-plans/');
});

test('a brain that could not read the account opens when the background process comes back while an account retry is still reading', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      frameReadsUnanswered(endpoint);
    },
  });
  await window.shownAt(AT_TEAM_PLANS);
  await screen.findByRole('heading', { name: "Your account couldn't be loaded." });
  const heldReads: (() => void)[] = [];
  window.endpoint.answerLocal(
    'account.get',
    () =>
      new Promise<Response>((resolve) => {
        heldReads.push(() => resolve(window.endpoint.stateAnswer('cloud_unreachable')));
      }),
  );
  const backgroundProcess = issued(clients().thisComputer ?? undefined).backgroundProcess;

  window.endpoint.setBackgroundHostStatus('running');
  await expect.poll(() => heldReads.length).toBe(1);
  window.endpoint.setBackgroundHostStatus('connecting');
  await expect.poll(() => backgroundProcess.current()).toBe('connecting');
  window.endpoint.setBackgroundHostStatus('running');
  await expect.poll(() => backgroundProcess.current()).toBe('running');
  endpointAnswerReadableAccount(window.endpoint);
  heldReads[0]?.();

  await window.shownAt('/acme/team-plans/');
});

test('a brain that could not read the account opens once the account is readable when the background process was already running', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () =>
        screen.queryByRole('heading', { name: "Your account couldn't be loaded." }) === null
          ? endpoint.stateAnswer('cloud_unreachable')
          : {
              kind: 'signed_in',
              cloudOrigin: DESKTOP_CLOUD_SERVER,
              accountId: 'usr_ada',
              email: null,
              saved: true,
            },
      );
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      cloudBrainPageUnreachable(endpoint);
      endpoint.setBackgroundHostStatus('running');
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  expect(issued(clients().thisComputer ?? undefined).backgroundProcess.current()).toBe('running');

  await window.shownAt('/acme/team-plans/');
});

function endpointAnswerReadableAccount(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
    accountId: 'usr_ada',
    email: null,
    saved: true,
  }));
  cloudBrainPageUnreachable(endpoint);
  teamPlansReadable(endpoint);
}

function teamPlansRecord() {
  return {
    kind: 'cloud' as const,
    id: BRAIN_ID,
    workspaceId: 'wsp_acme',
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    workspaceStanding: 'member' as const,
    name: 'Team plans',
    alias: 'team-plans',
    description: '',
    audience: 'team' as const,
    status: 'ready' as const,
    origin: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    url: 'https://cloud.example/acme/team-plans/',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
    lastOpenedAt: null,
    owners: [],
  };
}

test('a desktop guest opens a brain by ID without a workspace membership or browser link', async () => {
  retryReadsAtOnce();
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      answerAsAnEmptyCloudBrain(endpoint);
      const guest = {
        ...teamPlansRecord(),
        workspaceStanding: 'guest' as const,
        url: null,
        ...brainCapabilities({
          kind: 'role',
          standing: 'guest',
          role: 'editor',
          workspaceReadOnly: false,
        }),
      };
      endpoint.answerCloud('brains.get', () => guest);
      endpoint.answerCloud('brains.list', () => ({ items: [guest], nextCursor: null }));
      endpoint.answerCloud('workspaces.brains.get', () => guest);
      endpoint.answerCloud('brains.server.get', () => ({
        serverInstanceId: 'guest-brain',
        runtimeVersion: '0.0.0-unknown',
        protocolVersion: 1,
        serves: {
          history: false,
          comments: false,
          search: false,
          uploads: false,
          trash: false,
          deleteUndo: false,
          linkGraph: false,
          agentThreads: false,
          skillMoves: false,
        },
        uploadLimits: null,
        trashRetentionDays: null,
        collaborationKeepAlive: null,
        editorOpenByteLimit: null,
      }));
      endpoint.answerCloud('me.brains.markOpened', () => ({
        brainId: BRAIN_ID,
        lastOpenedAt: '2026-11-17T12:00:00Z',
      }));
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      endpoint.answerRelay((relay) => relay.join());
    },
  });
  await desktop.shownAt('/acme/team-plans/');
  await expect
    .poll(() => cloudCallsThrough(desktop.endpoint))
    .toContain(`POST /v1/me/brains/${BRAIN_ID}/mark-opened`);
  expect(
    cloudCallsThrough(desktop.endpoint).filter((call) => /\/(members|audience)$/.test(call)),
  ).toEqual([]);
  expect(cloudCallsThrough(desktop.endpoint)).toContain(`GET /v1/brains/${BRAIN_ID}`);
  expect(cloudCallsThrough(desktop.endpoint)).not.toContain('GET /v1/workspaces/wsp_acme');
});

function teamPlansReadable(
  endpoint: LocalEndpointStandIn,
  beforeAnswer: () => Promise<void> = async () => {},
): void {
  let asked = 0;
  endpoint.answerCloud('brains.get', async () => {
    asked += 1;
    if (asked === 1) await beforeAnswer();
    return Response.json(teamPlansRecord());
  });
}

function addressesTaken(): readonly string[] {
  const seen: string[] = [];
  const stop = desktopWindowRouter().history.subscribe(({ location }) =>
    seen.push(location.pathname),
  );
  onTestFinished(stop);
  return seen;
}

const Q4_REVIEW = { kind: 'doc', path: storedDocumentPath('plans/q4 review.md') } as const;

test('a window opened for a Cloud brain this account can open goes to the brain at the document, leaving no step behind in its history', async () => {
  const initialHistoryLength = globalThis.window.history.length;
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });

  await window.shownAt('/acme/team-plans/');
  expect(desktopWindowRouter().state.location.hash).toBe('/plans/q4 review.md');
  expect(desktopWindowRouter().history.length).toBe(initialHistoryLength);
});

test('a running window handed a Cloud brain it can show moves there in place, never through the address by identity', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  await window.shownAt('/');
  const visited = addressesTaken();

  window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW });

  await window.shownAt('/acme/team-plans/~/plans/q4 review.md');
  expect(desktopWindowRouter().state.location.hash).toBe('');
  expect(visited.some((pathname) => pathname.startsWith('/acme/team-plans/~/plans/'))).toBe(true);
  expect(visited.filter((pathname) => pathname.startsWith('/cloud_brain/'))).toEqual([]);
});

test("a target naming a document in the Cloud brain a window already shows keeps that brain's page mounted", async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  await window.shownAt('/acme/team-plans/');
  const brainPage = await screen.findByRole('heading', { level: 1 });
  const visited = addressesTaken();

  window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW });

  await expect
    .poll(() => desktopWindowRouter().state.location.pathname)
    .toBe('/acme/team-plans/~/plans/q4 review.md');
  expect(brainPage.isConnected).toBe(true);
  expect(visited).not.toEqual([]);
  expect(visited.filter((pathname) => pathname.startsWith('/cloud_brain/'))).toEqual([]);
});

test('a target naming no destination in the Cloud brain a window shows at a document leaves the window at that document', async () => {
  retryReadsAtOnce();
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      signedInThisComputer(endpoint);
      frameReadsUnanswered(endpoint);
      teamPlansReadable(endpoint);
    },
  });
  await window.shownAt('/acme/team-plans/');
  window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW });
  await window.shownAt('/acme/team-plans/~/plans/q4 review.md');

  const delivery = window.bridge.sendTarget({ kind: 'brain', brain: TEAM_PLANS });
  await expect
    .poll(() => window.bridge.requests.reports.some(({ settled }) => (settled ?? 0) >= delivery))
    .toBe(true);

  expect(desktopWindowRouter().state.location.pathname).toBe(
    '/acme/team-plans/~/plans/q4 review.md',
  );
});

async function openDuringInitialSelection(
  selection: 'saved-page' | 'readme' | 'removed-attachment' | 'remapped-document' = 'saved-page',
  whileOpening: (router: ShellRouter) => void = () => {},
) {
  retryReadsAtOnce();
  const { id: userId } = SETTINGS_API_ACCOUNT;
  const previousTab = docTabId('before-kill.md');
  const restoringAttachment =
    selection === 'removed-attachment' || selection === 'remapped-document';
  const tabSession = issued(
    editorTabSessionItem(
      {
        per: 'brain',
        brain: {
          host: 'cloud',
          account: { server: DESKTOP_CLOUD_SERVER, accountId: userId },
          brainId: TEAM_PLANS.brainId,
        },
      },
      'main',
    ),
  );
  onTestFinished(() => {
    tabSession.remove();
  });
  if (selection !== 'readme') {
    const panes = [
      {
        id: 'pane-main',
        openTabs: [previousTab],
        pinnedTabIds: [],
        activeTabId: previousTab,
        size: 100,
      },
    ];
    if (restoringAttachment) {
      const attachment = assetTabId(
        selection === 'removed-attachment' ? 'deleted.pdf' : 'settings.json',
      );
      panes[0].size = 50;
      panes.push({
        id: 'pane-attachment',
        openTabs: [attachment],
        pinnedTabIds: [],
        activeTabId: attachment,
        size: 50,
      });
    }
    writeEditorTabSession(
      tabSession,
      createEditorTabSessionState(
        hydrateEditorWorkspace({
          panes,
          focusedPaneId: restoringAttachment ? 'pane-attachment' : 'pane-main',
        }),
        NO_RECORDED_TAB_IDS,
      ),
    );
  }

  const bootstrap = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  const listing = Promise.withResolvers<void>();
  if (!restoringAttachment) listing.resolve();
  const listingApplied = Promise.withResolvers<void>();
  const stopWatchingListing = subscribePageListRefreshes(({ snapshot }) => {
    if (snapshot.confirmed) listingApplied.resolve();
  });
  let bootstrapAsked = false;
  let linkAsked = false;
  releaseHeldWork = async () => {
    stopWatchingListing();
    bootstrap.resolve();
    lookup.resolve();
    listing.resolve();
    if (restoringAttachment) await expect.poll(pageListRefreshInFlightAttempt).toBeNull();
  };
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      answerAsAnEmptyCloudBrain(endpoint);
      teamPlansReadable(endpoint);
      const teamPlansBrain = () => ({
        kind: 'cloud' as const,
        id: BRAIN_ID,
        workspaceId: 'wsp_acme',
        workspaceAlias: 'acme',
        workspaceName: 'Acme',
        workspaceStanding: 'member' as const,
        name: 'Team plans',
        alias: 'team-plans',
        description: '',
        audience: 'team' as const,
        status: 'ready' as const,
        origin: null,
        url: null,
        collabUrl: null,
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        lastOpenedAt: null,
        owners: [],
        ...brainCapabilities({
          kind: 'role',
          standing: 'member',
          role: 'editor',
          workspaceReadOnly: false,
        }),
      });
      endpoint.answerCloud('workspaces.brains.get', teamPlansBrain);
      for (const operation of [
        'me.invitations.list',
        'me.joinableWorkspaces.list',
        'workspaces.get',
        'brains.site.pages.list',
        'brains.documents.lookup',
        'brains.members.list',
      ] as const)
        endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
      endpoint.answerCloud('me.brains.markOpened', () => ({
        brainId: BRAIN_ID,
        lastOpenedAt: '2026-11-17T12:00:00Z',
      }));
      endpoint.answerCloud('workspaces.list', () =>
        cloudWorkspaceListAnswer([{ workspaceId: 'wsp_acme', alias: 'acme' }]),
      );
      endpoint.answerCloud('workspaces.brains.list', () => ({ items: [], nextCursor: null }));
      const documentPaths = [
        selection === 'readme' ? 'README.md' : 'before-kill.md',
        'plans/q4 review.md',
      ];
      if (selection === 'remapped-document') documentPaths.push('settings.json');
      const documents = documentPaths.map((path) =>
        documentItem(path, {
          size: 1,
          title: path.slice(0, path.length - pageExtensionOf(path).length),
        }),
      );
      endpoint.answerCloud('brains.files.list', async (request) => {
        await listing.promise;
        return filesAnswer(documents)(request);
      });
      endpoint.answerCloud('brains.server.get', async () => {
        bootstrapAsked = true;
        await bootstrap.promise;
        return {
          serverInstanceId: 'restored-tab-brain',
          runtimeVersion: '0.0.0-unknown',
          protocolVersion: 1,
          serves: {
            history: false,
            comments: false,
            search: false,
            uploads: false,
            trash: false,
            deleteUndo: false,
            linkGraph: false,
            agentThreads: false,
            skillMoves: false,
          },
          uploadLimits: null,
          trashRetentionDays: null,
          collaborationKeepAlive: null,
          editorOpenByteLimit: null,
        };
      });
      endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
      endpoint.answerRelay((relay) => relay.join());
    },
  });
  whileOpening(desktop.router);
  await desktop.shownAt('/acme/team-plans/');
  await expect.poll(() => bootstrapAsked).toBe(true);
  teamPlansReadable(desktop.endpoint, async () => {
    linkAsked = true;
    await lookup.promise;
  });
  await queryClient.invalidateQueries({
    queryKey: shellQueries(userId).brain(BRAIN_ID).queryKey,
    refetchType: 'none',
  });

  return {
    desktop,
    lookup: lookup.promise,
    noteLookup() {
      linkAsked = true;
    },
    releaseListing() {
      listing.resolve();
      return listingApplied.promise;
    },
    releaseLookup: lookup.resolve,
    async allowInitialSelection() {
      await expect.poll(() => linkAsked).toBe(true);
      bootstrap.resolve();
      if (selection === 'readme') await listingApplied.promise;
    },
    async follow(
      target: Parameters<typeof goToWindowTarget>[1],
      whileFollowing: () => Promise<void>,
    ) {
      const following = goToWindowTarget(desktop.router, target);
      void following.catch(() => {});
      await withCleanup(whileFollowing, [
        async () => {
          bootstrap.resolve();
          lookup.resolve();
          listing.resolve();
          await following;
        },
      ]);
    },
  };
}

test('a Cloud link opens its document when the previous tab restores during lookup', async () => {
  const start = await openDuringInitialSelection();
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('Back during the save for a Cloud link keeps the page the reader returned to', async () => {
  const start = await openDuringInitialSelection();
  const saved = Promise.withResolvers<void>();
  let saving = false;
  const otherBrainId = issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000002'));
  start.desktop.endpoint.answerCloud('brains.get', async (request) => {
    if (new URL(request.url).pathname.split('/')[3] !== otherBrainId)
      return Response.json(teamPlansRecord());
    start.noteLookup();
    await start.lookup;
    return {
      kind: 'cloud' as const,
      id: otherBrainId,
      workspaceId: 'wsp_acme',
      workspaceAlias: 'acme',
      workspaceName: 'Acme',
      workspaceStanding: 'member' as const,
      name: 'Other brain',
      alias: 'other-brain',
      description: '',
      audience: 'team',
      status: 'ready',
      origin: null,
      collabUrl: null,
      createdAt: '2026-09-01T09:00:00.000Z',
      updatedAt: '2026-10-02T10:30:00.000Z',
      lastOpenedAt: null,
      owners: [],
      url: 'https://cloud.example/acme/other-brain/',
      ...brainCapabilities({
        kind: 'role',
        standing: 'member',
        role: 'editor',
        workspaceReadOnly: false,
      }),
    };
  });

  let unregister = () => {};
  try {
    await start.follow(
      {
        kind: 'brain',
        brain: { ...TEAM_PLANS, brainId: otherBrainId },
        destination: { kind: 'agent-session', agentSession: 'unopened-session' },
      },
      async () => {
        try {
          await start.allowInitialSelection();
          await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
          unregister = registerBrainSessionRecovery({
            save: () => {
              saving = true;
              return saved.promise;
            },
            resume: () => {},
          });
          start.releaseLookup();
          await expect.poll(() => saving).toBe(true);
          const history = start.desktop.router.history;
          const destination = {
            pathname: '/acme/team-plans/',
            index: history.location.state.__TSR_index - 1,
          };
          let replacement: typeof destination | undefined;
          const back = Promise.withResolvers<{
            replacement: typeof destination | undefined;
            landing: typeof destination;
          }>();
          const stopWatching = history.subscribe(({ action, location }) => {
            const entry = { pathname: location.pathname, index: location.state.__TSR_index };
            if (action.type === 'REPLACE') replacement = entry;
            if (action.type === 'BACK' || (action.type === 'GO' && action.index === 0)) {
              back.resolve({ replacement, landing: entry });
            }
          });
          const unblock = history.block({
            blockerFn: ({ action }) => {
              if (action === 'BACK') {
                globalThis.window.history.replaceState(globalThis.window.history.state, '');
              }
              return false;
            },
            enableBeforeUnload: false,
          });
          try {
            globalThis.window.history.back();
            await expect.poll(() => back.promise).toBeDefined();
            expect(await back.promise).toEqual({ replacement: destination, landing: destination });
            await start.desktop.shownAt('/acme/team-plans/');
          } finally {
            unblock();
            stopWatching();
          }
        } finally {
          saved.resolve();
        }
      },
    );
  } finally {
    unregister();
  }

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
  const chatRequests: string[] = [];
  const stop = subscribeToOpenAgentChatRequests(
    (chatId) => chatRequests.push(chatId),
    brainKey({ ...TEAM_PLANS, brainId: otherBrainId }),
  );
  stop();
  expect(chatRequests).toEqual([]);
});

test('Back to the starting local document supersedes a pending Cloud arrival', async () => {
  const { innerWidth: width, innerHeight: height } = globalThis.window;
  onTestFinished(() => page.viewport(width, height));
  const desktop = await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['note.md', 'plan.md'],
    documentText: (path) => `Text for ${path}`,
  });
  const history = desktop.router.history;
  const first = `${history.location.pathname}#/note.md`;
  const second = `${history.location.pathname}#/plan.md`;
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  await expect.element(page.getByText('Text for note.md', { exact: true })).toBeVisible();
  expect(history.location.href).toBe(first);
  const firstIndex = history.location.state.__TSR_index;

  const order = takePlaceInNavigationOrder(desktop.router);
  const returned = Promise.withResolvers<number>();
  onTestFinished(
    history.subscribe(({ action, location }) => {
      if (action.type === 'BACK' && location.href === first)
        returned.resolve(location.state.__TSR_index);
    }),
  );
  pushRoute('#/plan.md');
  await expect.element(page.getByText('Text for plan.md', { exact: true })).toBeVisible();
  expect(history.location).toMatchObject({ href: second, state: { __TSR_index: firstIndex + 1 } });

  globalThis.window.history.back();
  await expect.poll(() => returned.promise).toBe(firstIndex);
  expect(history.location).toMatchObject({ href: first, state: { __TSR_index: firstIndex } });
  expect(order.superseded()).toBe(true);
});

test('closing the restored tab during link lookup keeps the new root entry', async () => {
  const start = await openDuringInitialSelection();
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
    start.desktop.sendMenuAction('close-active-tab-or-window');
    await start.desktop.shownAt('/acme/team-plans/');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
});

test('a Cloud link opens its document when a new window selects its README during lookup', async () => {
  const start = await openDuringInitialSelection('readme');
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt('/acme/team-plans/~/README.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('a Cloud link survives removal of a missing attachment from the restored tabs', async () => {
  const start = await openDuringInitialSelection('removed-attachment');
  const visited = addressesTaken();
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await expect.poll(() => visited.some((address) => address.endsWith('/deleted.pdf'))).toBe(true);
    await start.releaseListing();
    await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('a Cloud link survives automatic reconciliation at the same visible address', async () => {
  const start = await openDuringInitialSelection('remapped-document');
  const remapped = '/acme/team-plans/~/settings.json';
  await start.follow({ kind: 'brain', brain: TEAM_PLANS, destination: Q4_REVIEW }, async () => {
    await start.allowInitialSelection();
    await start.desktop.shownAt(remapped);
    const restored = start.desktop.router.history.location;
    await start.releaseListing();
    await expect
      .poll(() => start.desktop.router.history.location.state.__TSR_index)
      .toBe(restored.state.__TSR_index + 1);
    expect(start.desktop.router.history.location.href).toBe(restored.href);
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

function switchStatus() {
  return document.querySelector('[data-slot="shell-switch-status"]')?.textContent;
}

function holdBrainSave() {
  const saved = Promise.withResolvers<void>();
  let saving = false;
  onTestFinished(
    registerBrainSessionRecovery({
      save: () => {
        saving = true;
        return saved.promise;
      },
      resume: () => {},
    }),
  );
  onTestFinished(() => saved.resolve());
  return {
    asked: () => expect.poll(() => saving).toBe(true),
    finish: () => saved.resolve(),
  };
}

test.each([
  { opened: 'the previous tab', selection: 'saved-page', first: 'before-kill.md' },
  { opened: 'its README', selection: 'readme', first: 'README.md' },
] as const)(
  'a click on Home goes Home when the brain opens $opened by itself before its work is saved',
  async ({ selection, first }) => {
    const { innerWidth: width, innerHeight: height } = globalThis.window;
    onTestFinished(() => page.viewport(width, height));
    await page.viewport(1600, 900);
    const start = await openDuringInitialSelection(selection);
    const save = holdBrainSave();
    const notice = page.getByRole('dialog', { name: 'Opening Home' });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await page.getByRole('link', { name: 'Home', exact: true }).click();
    await save.asked();
    expect(switchStatus()).toBe('Opening Home');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await expect.element(notice).toBeInTheDocument();
    vi.useRealTimers();

    start.noteLookup();
    start.releaseLookup();
    await start.allowInitialSelection();
    await start.desktop.shownAt(`/acme/team-plans/~/${first}`);
    expect(switchStatus()).toBe('Opening Home');
    await expect.element(notice).toBeInTheDocument();
    save.finish();

    await start.desktop.shownAt('/acme');
    expect(switchStatus()).toBe('');
    await expect.element(notice).not.toBeInTheDocument();
  },
);

async function goHomeDuringInitialSelection(
  whileSaving: (start: Awaited<ReturnType<typeof openDuringInitialSelection>>) => Promise<void>,
  {
    beforeLeaving = async () => {},
    chosenWhileOpening = false,
    selection = 'saved-page',
  }: {
    beforeLeaving?: typeof whileSaving;
    chosenWhileOpening?: boolean;
    selection?: 'saved-page' | 'readme';
  } = {},
) {
  let order: NavigationOrder | undefined;
  const start = await openDuringInitialSelection(selection, (router) => {
    if (!chosenWhileOpening) return;
    expect(router.state.resolvedLocation?.pathname).not.toBe(router.state.location.pathname);
    order = takePlaceInNavigationOrder(router);
  });
  await beforeLeaving(start);
  const save = holdBrainSave();
  const { router } = start.desktop;
  const leaving = openShellPage(
    router,
    {
      name: 'Acme',
      arrivalPath: '/acme',
      focus: 'stay',
      navigate: () => router.navigate({ to: '/$workspace', params: { workspace: 'acme' } }),
    },
    order?.attempt(),
  );
  await save.asked();
  start.noteLookup();
  start.releaseLookup();
  await withCleanup(
    () => whileSaving(start),
    [
      async () => {
        save.finish();
        await leaving;
      },
    ],
  );
  return start;
}

async function showPreviousTab(
  start: Awaited<ReturnType<typeof openDuringInitialSelection>>,
): Promise<void> {
  await start.allowInitialSelection();
  await start.desktop.shownAt('/acme/team-plans/~/before-kill.md');
}

test('a page chosen before the brain had loaded opens when the brain opens the previous tab by itself', async () => {
  const start = await goHomeDuringInitialSelection(showPreviousTab, { chosenWhileOpening: true });

  await start.desktop.shownAt('/acme');
});

test('Back after the brain opened the previous tab by itself wins over an earlier click on Home', async () => {
  await goHomeDuringInitialSelection(async (start) => {
    await showPreviousTab(start);
    expect(switchStatus()).toBe('Opening Acme');
    start.desktop.router.history.back();
    await start.desktop.shownAt('/acme/team-plans/');
    expect(switchStatus()).toBe('');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
});

test('a page the reader opens after the brain opened the previous tab by itself wins over an earlier click on Home', async () => {
  await goHomeDuringInitialSelection(async (start) => {
    await showPreviousTab(start);
    pushRoute('#/plans/q4%20review.md');
    await start.desktop.shownAt('/acme/team-plans/~/plans/q4 review.md');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('a page the reader opens while the brain still loads wins over an earlier click on Home', async () => {
  await goHomeDuringInitialSelection(async (start) => {
    pushRoute('#/plans/q4%20review.md');
    await start.desktop.shownAt('/acme/team-plans/~/plans/q4 review.md');
    await start.allowInitialSelection();
    await expect.element(page.getByRole('button', { name: 'Close before-kill.md' })).toBeVisible();
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/~/plans/q4%20review.md');
});

test('closing the brain settings during the save leaves an earlier click on Home in force', async () => {
  const start = await goHomeDuringInitialSelection(
    async ({ desktop }) => {
      closeBrainSettings(desktop.router, '/acme/team-plans');
      await expect.poll(() => globalThis.window.location.search).toBe('');
    },
    { beforeLeaving: ({ desktop }) => openBrainSettingsSection(desktop.router, 'general') },
  );

  await start.desktop.shownAt('/acme');
});

test('opening the brain settings after the brain opened its README by itself leaves an earlier click on Home in force', async () => {
  const start = await goHomeDuringInitialSelection(
    async (start) => {
      await start.allowInitialSelection();
      await start.desktop.shownAt('/acme/team-plans/~/README.md');
      await openBrainSettingsSection(start.desktop.router, 'general');
      expect(globalThis.window.location.search).toBe('?settings=general');
    },
    { selection: 'readme' },
  );

  await start.desktop.shownAt('/acme');
});

function nextPage(router: ShellRouter, pathname: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  onTestFinished(
    router.history.subscribe(({ location }) => {
      if (location.pathname === pathname) resolve();
    }),
  );
  return promise;
}

test.each([
  {
    reported: 'a new name for the page shown',
    next: '/acme/team-plans/~/after-kill.md',
    listen: () => {
      const listener = vi.spyOn(ProviderPool.prototype, 'setOnRenameRedirect');
      return () =>
        listener.mock.lastCall?.[0]?.({
          fromDocumentPath: 'before-kill.md',
          toDocumentPath: 'after-kill.md',
          hadOpenProvider: true,
          hadSynced: true,
        });
    },
  },
  {
    reported: 'that the page shown was deleted',
    next: '/acme/team-plans/',
    listen: () => {
      const listener = vi.spyOn(ProviderPool.prototype, 'setOnDocDeleted');
      return () =>
        listener.mock.lastCall?.[0]?.({ documentPath: 'before-kill.md', hadOpenProvider: true });
    },
  },
  {
    reported: 'that the new page shown was discarded in another window',
    next: '/acme/team-plans/',
    listen: () => {
      const listener = vi.spyOn(ProviderPool.prototype, 'setOnDraftChangedElsewhere');
      return () =>
        listener.mock.lastCall?.[0]?.({
          fromDocumentPath: 'before-kill.md',
          toDocumentPath: null,
          wasActive: true,
        });
    },
  },
])('a click on Home stays in force when the brain hears $reported', async ({ next, listen }) => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const report = listen();
  const start = await goHomeDuringInitialSelection(async (start) => {
    await showPreviousTab(start);
    const shown = nextPage(start.desktop.router, next);
    report();
    await shown;
  });

  await start.desktop.shownAt('/acme');
});

test('closing the README that the brain opened by itself wins over an earlier click on Home', async () => {
  await goHomeDuringInitialSelection(
    async (start) => {
      await start.allowInitialSelection();
      await start.desktop.shownAt('/acme/team-plans/~/README.md');
      start.desktop.sendMenuAction('close-active-tab-or-window');
      await start.desktop.shownAt('/acme/team-plans/');
    },
    { selection: 'readme' },
  );

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
});

test('a page the reader opens supersedes a link that arrived while the brain was loading and is still being looked up', async () => {
  let order: NavigationOrder | undefined;
  const start = await openDuringInitialSelection('saved-page', (router) => {
    order = takePlaceInNavigationOrder(router);
  });
  expect(order?.superseded()).toBe(false);

  pushRoute('#/plans/q4%20review.md');
  await start.desktop.shownAt('/acme/team-plans/~/plans/q4 review.md');

  expect(order?.superseded()).toBe(true);
});

test('Back wins over an earlier click on Home when the page rewrites its history state on the way back', async () => {
  await goHomeDuringInitialSelection(async (start) => {
    await showPreviousTab(start);
    const { history } = start.desktop.router;
    onTestFinished(
      history.block({
        blockerFn: ({ action }) => {
          if (action === 'BACK')
            globalThis.window.history.replaceState(globalThis.window.history.state, '');
          return false;
        },
        enableBeforeUnload: false,
      }),
    );
    globalThis.window.history.back();
    await start.desktop.shownAt('/acme/team-plans/');
  });

  expect(globalThis.window.location.pathname).toBe('/acme/team-plans/');
});

test('a workspace chosen while the window looks up the Cloud brain it brings back is where the window goes, although the brain arrives before the workspace has answered', async () => {
  retryReadsAtOnce();
  const { innerWidth: width, innerHeight: height } = globalThis.window;
  onTestFinished(() => page.viewport(width, height));
  await page.viewport(1600, 900);
  const lookup = Promise.withResolvers<void>();
  const landing = Promise.withResolvers<void>();
  releaseHeldWork = async () => {
    lookup.resolve();
    landing.resolve();
  };
  let landingAsked = false;
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    prepare: (endpoint) => {
      answerDesktopAccount(endpoint, () => true);
      cloudBrainPageUnreachable(endpoint);
      answerAsAnEmptyCloudBrain(endpoint);
      teamPlansReadable(endpoint, () => lookup.promise);
      endpoint.answerCloud('workspaces.list', () =>
        cloudWorkspaceListAnswer([{ workspaceId: 'wsp_acme', alias: 'acme' }]),
      );
      endpoint.answerCloud('workspaces.brains.list', async () => {
        landingAsked = true;
        await landing.promise;
        return { items: [], nextCursor: null };
      });
      for (const operation of [
        'workspaces.get',
        'workspaces.brains.get',
        'brains.members.list',
      ] as const)
        endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
    },
  });
  await page.getByRole('button', { name: 'Choose a workspace' }).click();
  await page.getByRole('menuitem', { name: /acme/ }).click();
  await expect.poll(() => landingAsked).toBe(true);
  expect(globalThis.window.location.pathname).toBe(AT_TEAM_PLANS);

  lookup.resolve();
  await expect.poll(() => globalThis.window.location.pathname).toBe('/acme/team-plans/');
  landing.resolve();

  await window.shownAt('/acme');
});
