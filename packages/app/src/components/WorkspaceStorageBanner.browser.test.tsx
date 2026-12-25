import { parseCloudServer, storageName, storageNameBase } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  type MeasureUsage,
  planLimitOf,
  usageStatusOf,
  type WorkspaceSchema,
  type WorkspaceUsage,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { z } from 'zod';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { installShellClients } from '@/cloud-web/shell-data';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  bindBrowserBrainPrincipal,
  getControlPlane,
  setBrowserBrainId,
  setControlPlaneLinks,
} from '@/lib/brain-capabilities';
import { brainAnswerFor, brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  clearDocRefusedForStorage,
  markDocRefusedForStorage,
  resetBrainStorageStoreForTests,
} from '@/lib/brain-storage-store';
import { brainUsageAt } from '@/lib/brain-usage.test-helper';
import { createQueryClient, queryClient, refreshChannelReads } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { resetWorkspaceStorageNoticeForTests } from '@/lib/workspace-storage-notice';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
  unmountBannerToasts,
} from './header-banner-toast.test-helper';
import { WorkspaceStorageBanner } from './WorkspaceStorageBanner';

type Amount = { readonly usedBytes: number; readonly limitBytes: number };

const DISMISSAL_BASE = 'workspace-storage-notice-dismissed-v1';
const WORKSPACE_ID = '7d3c2a10-5b1e-4f2a-9c8d-0e1f2a3b4c5d';
const OTHER_WORKSPACE_ID = '0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';
const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const BRAIN_PATH = `/projects/${BRAIN_ID}/`;

type StorageRoute =
  | { readonly kind: 'answer'; readonly body: unknown }
  | { readonly kind: 'no-usage' }
  | { readonly kind: 'unavailable' };

const MEMBER_CAPABILITIES = workspaceCapabilities(
  workspaceCapabilityInputs({ permissions: { membership: 'applied', granted: new Set() } }),
).capabilities;

function listedWorkspace(workspaceId: string, route: StorageRoute) {
  return {
    id: workspaceId,
    name: 'Acme',
    alias: 'acme',
    description: '',
    kind: 'team',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    role: 'member',
    plan: TEAMS_PRO_PLAN,
    trial: null,
    billing: null,
    basePlanId: null,
    capabilities: { ...MEMBER_CAPABILITIES, leave: { allowed: true, reasons: [] } },
    ...(route.kind === 'answer' ? { usage: route.body } : {}),
  } satisfies Omit<z.input<typeof WorkspaceSchema>, 'usage' | 'plan'> & {
    readonly plan: typeof TEAMS_PRO_PLAN;
    readonly usage?: unknown;
  };
}

const control: {
  accountId: string;
  storage: Map<string, StorageRoute>;
  space: ReturnType<typeof brainRead> | null;
} = {
  accountId: 'account-ada',
  storage: new Map<string, StorageRoute>(),
  space: null,
};

const answered: Response[] = [];
const fetchMock = vi.fn<typeof fetch>();
let runnerUrl: string;

function envelopeResponse({ status, headers, body }: ReturnType<typeof publicApiErrorEnvelope>) {
  return new Response(body, { status, headers });
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const notFound = () => envelopeResponse(publicApiErrorEnvelope('NOT_FOUND', 'Not found'));

function respond(input: RequestInfo | URL): Response {
  const address = input instanceof Request ? input.url : String(input);
  const path = new URL(address, window.location.origin).pathname;
  if (path.endsWith(`/brains/${BRAIN_ID}`) && control.space !== null) return json(control.space);
  const read = /^\/v1\/workspaces\/([^/]+)$/.exec(path);
  if (read === null) return notFound();
  const workspaceId = decodeURIComponent(read[1] ?? '');
  const route = control.storage.get(workspaceId);
  if (route === undefined) return notFound();
  if (route.kind === 'unavailable')
    return envelopeResponse(
      publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Billing is temporarily unavailable'),
    );
  return json(listedWorkspace(workspaceId, route));
}

function answer(input: RequestInfo | URL): Promise<Response> {
  const response = respond(input);
  answered.push(response);
  return Promise.resolve(response);
}

function measured({ usedBytes, limitBytes }: Amount): MeasureUsage {
  return {
    unit: 'bytes',
    used: usedBytes,
    limit: limitBytes,
    status: usageStatusOf(usedBytes, planLimitOf(limitBytes)),
  };
}

function storage(documents: Amount, assets: Amount): WorkspaceUsage {
  return {
    documentStorage: measured(documents),
    assetStorage: measured(assets),
    brainCount: { unit: 'count', used: 1, limit: null, status: 'within' },
  };
}

function changedAssets(usage: WorkspaceUsage, change: Record<string, unknown>) {
  return { ...usage, assetStorage: { ...usage.assetStorage, ...change } };
}

const CREATOR = { documentStorage: 2_000_000_000, assetStorage: 10_000_000_000 };
const MAX = { documentStorage: 10_000_000_000, assetStorage: 50_000_000_000 };

const WITHIN = storage(
  { usedBytes: 1_200_000_000, limitBytes: CREATOR.documentStorage },
  { usedBytes: 4_000_000_000, limitBytes: CREATOR.assetStorage },
);
const PAGES_WITHIN_CREATOR = { usedBytes: 1_200_000_000, limitBytes: CREATOR.documentStorage };
const FILES_OVER_CREATOR = { usedBytes: 11_400_000_000, limitBytes: CREATOR.assetStorage };
const FILES_OVER = storage(PAGES_WITHIN_CREATOR, FILES_OVER_CREATOR);
const FILES_FURTHER_OVER = storage(
  { usedBytes: 1_300_000_000, limitBytes: CREATOR.documentStorage },
  { usedBytes: 12_600_000_000, limitBytes: CREATOR.assetStorage },
);
const BOTH_OVER = storage(
  { usedBytes: 2_500_000_000, limitBytes: CREATOR.documentStorage },
  { usedBytes: 11_400_000_000, limitBytes: CREATOR.assetStorage },
);
const FILES_OVER_ON_MAX = storage(
  { usedBytes: 2_500_000_000, limitBytes: MAX.documentStorage },
  { usedBytes: 61_000_000_000, limitBytes: MAX.assetStorage },
);

const FILES_NEAR = storage(PAGES_WITHIN_CREATOR, {
  usedBytes: 9_200_000_000,
  limitBytes: CREATOR.assetStorage,
});
const BOTH_NEAR = storage(
  { usedBytes: 1_900_000_000, limitBytes: CREATOR.documentStorage },
  { usedBytes: 9_200_000_000, limitBytes: CREATOR.assetStorage },
);

function serve(body: WorkspaceUsage, workspaceId = WORKSPACE_ID): void {
  control.storage.set(workspaceId, { kind: 'answer', body });
}

function brainRead(databaseBytes: number) {
  return {
    ...brainAnswerFor(BRAIN_ID, brainPrincipalFor('editor')),
    usage: brainUsageAt({ databaseStorage: databaseBytes }),
  };
}

function editBrainAsEditor(): void {
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
}

const usageReads = () =>
  fetchMock.mock.calls.filter(([input]) => {
    const address = new URL(input instanceof Request ? input.url : String(input), location.origin);
    return (
      /\/brains\/[^/]+$/.test(address.pathname) &&
      address.searchParams.get('includeUsage') === 'true'
    );
  }).length;

let cloudWebMark: HTMLMetaElement | null = null;

function openCloudBrain(workspaceId = WORKSPACE_ID, brainPath = BRAIN_PATH): void {
  cloudWebMark ??= markPageAsCloudWeb();
  installShellClients();
  history.replaceState(history.state, '', brainPath);
  setControlPlaneLinks({
    workspaceId,
    signOutUrl: '/auth/sign-out',
    loginUrl: '/login',
  });
}

const v1Reads = () =>
  fetchMock.mock.calls
    .map(
      ([input]) => new URL(input instanceof Request ? input.url : String(input), location.origin),
    )
    .filter((url) => url.pathname.startsWith('/v1/'));

const storageReadsOf = (workspaceId: string) =>
  v1Reads().filter(
    (url) =>
      url.pathname === `/v1/workspaces/${workspaceId}` &&
      url.searchParams.get('includeUsage') === 'true',
  ).length;

const storageReads = () =>
  v1Reads().filter(
    (url) =>
      url.pathname.startsWith('/v1/workspaces/') && url.searchParams.get('includeUsage') === 'true',
  ).length;

const dismissals = () =>
  Object.entries(localStorage).filter(([key]) => storageNameBase(key) === DISMISSAL_BASE);

function dismissalNameFor(accountId: string, workspaceId: string): string | undefined {
  const server = parseCloudServer(location.origin);
  return server === undefined
    ? undefined
    : storageName(DISMISSAL_BASE, {
        per: 'workspace',
        workspace: { host: 'cloud', account: { server, accountId }, workspaceId },
      });
}

function clearDismissals(): void {
  for (const [key] of dismissals()) localStorage.removeItem(key);
}

function renderBanner(ui: ReactElement = <WorkspaceStorageBanner />) {
  bindPageAccount(control.accountId);
  return renderWithI18n(
    <>
      <BannerToaster />
      {ui}
    </>,
  );
}

async function openBanner(): Promise<HTMLElement> {
  renderBanner();
  return screen.findByTestId('workspace-storage-banner');
}

function retryingAtOnce(ui: ReactElement): ReactElement {
  const client = createQueryClient();
  retryReadsAtOnce(client);
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}

async function settleAnsweredReads(reads: number): Promise<void> {
  await waitFor(() => expect(storageReads()).toBe(reads));
  await waitFor(() => expect(answered.every((response) => response.bodyUsed)).toBe(true));
  await act(async () => {});
  await settleBannerToasts();
}

async function expectNoBannerAfterRead(reads = 1): Promise<void> {
  renderBanner();
  await settleAnsweredReads(reads);
  expect(screen.queryByTestId('workspace-storage-banner')).toBeNull();
}

function reload(): void {
  unmountBannerToasts();
  queryClient.clear();
  resetPageAccountForTests();
  resetWorkspaceStorageNoticeForTests();
  fetchMock.mockClear();
  answered.length = 0;
}

beforeEach(() => {
  runnerUrl = location.href;
  control.accountId = 'account-ada';
  control.storage.clear();
  control.space = null;
  answered.length = 0;
  clearDismissals();
  resetWorkspaceStorageNoticeForTests();
  fetchMock.mockReset().mockImplementation(answer);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(async () => {
  await closeBannerToasts();
  resetPageAccountForTests();
  resetBrainStorageStoreForTests();
  queryClient.clear();
  setBrowserBrainId(null);
  setControlPlaneLinks(null);
  cloudWebMark?.remove();
  cloudWebMark = null;
  clearDismissals();
  history.replaceState(history.state, '', runnerUrl);
  vi.unstubAllGlobals();
});

describe('the over-limit banner in a cloud brain', () => {
  test("reads only its workspace's storage, as the page's account, and a dismissal holds for that account", async () => {
    control.accountId = 'account-page';
    serve(FILES_OVER);
    serve(FILES_OVER, OTHER_WORKSPACE_ID);
    openCloudBrain();

    const banner = await openBanner();
    expect(banner.textContent).toContain('11.4 GB of 10 GB of assets');
    expect(v1Reads().map((url) => url.pathname)).toEqual([`/v1/workspaces/${WORKSPACE_ID}`]);
    expect(storageReadsOf(WORKSPACE_ID)).toBe(1);

    await userEvent.click(closeToastButton(banner));
    expect(dismissals().map(([key]) => key)).toEqual([
      dismissalNameFor('account-page', WORKSPACE_ID),
    ]);
  });

  test('a brain opened by its names says which limit is over and links to the workspace storage settings by id', async () => {
    serve(FILES_OVER);
    openCloudBrain(WORKSPACE_ID, '/acme/product-specs/');

    const banner = await openBanner();
    expect(banner.dataset.type).toBe('warning');
    expect(banner.textContent).toContain(
      'This workspace is over its storage plan: 11.4 GB of 10 GB of assets.',
    );
    expect(screen.getByRole('link', { name: 'See storage' }).getAttribute('href')).toBe(
      `${location.origin}/~/workspaces/${WORKSPACE_ID}/settings/storage`,
    );
  });

  test.each<{ read: string; route: StorageRoute; reads?: number }>([
    { read: 'a within answer', route: { kind: 'answer', body: WITHIN } },
    { read: 'a failed read, tried again once', route: { kind: 'unavailable' }, reads: 2 },
    {
      read: 'a control plane that lists the workspace without its usage',
      route: { kind: 'no-usage' },
    },
    {
      read: 'an answer that does not match the usage contract',
      route: { kind: 'answer', body: changedAssets(FILES_OVER, { used: 'lots' }) },
    },
  ])('shows nothing after $read', async ({ route, reads = 1 }) => {
    control.storage.set(WORKSPACE_ID, route);
    openCloudBrain();

    renderBanner(retryingAtOnce(<WorkspaceStorageBanner />));
    await settleAnsweredReads(reads);

    expect(screen.queryByTestId('workspace-storage-banner')).toBeNull();
  });

  test('a Guest makes no workspace usage request on open or capacity refresh', async () => {
    serve(FILES_OVER);
    openCloudBrain();
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal({
      ...brainPrincipalFor('editor'),
      ...brainCapabilities({
        kind: 'role',
        standing: 'guest',
        role: 'editor',
        workspaceReadOnly: false,
      }),
    });
    const banner = renderBanner();
    await settleBannerToasts();
    act(() => refreshChannelReads(['capacity']));
    await settleBannerToasts();
    banner.unmount();
    expect(storageReadsOf(WORKSPACE_ID)).toBe(0);
  });

  test('shows nothing when the workspace of the open brain is not one the person belongs to', async () => {
    serve(FILES_OVER, OTHER_WORKSPACE_ID);
    openCloudBrain();

    await expectNoBannerAfterRead();
  });

  test("reads nothing until the page's account is known, then shows the warning", async () => {
    serve(FILES_OVER);
    openCloudBrain();

    renderWithI18n(
      <>
        <BannerToaster />
        <WorkspaceStorageBanner />
      </>,
    );
    await settleBannerToasts();
    expect(v1Reads()).toEqual([]);
    expect(screen.queryByTestId('workspace-storage-banner')).toBeNull();

    act(() => {
      bindPageAccount(control.accountId);
    });

    expect((await screen.findByTestId('workspace-storage-banner')).textContent).toContain(
      '11.4 GB of 10 GB of assets',
    );
    expect(storageReadsOf(WORKSPACE_ID)).toBe(1);
  });

  test('a local brain makes no storage read', async () => {
    serve(FILES_OVER);
    openCloudBrain();
    await openBanner();
    expect(storageReads()).toBe(1);

    reload();
    cloudWebMark?.remove();
    cloudWebMark = null;
    history.replaceState(history.state, '', runnerUrl);
    expect(getControlPlane().kind).toBe('none');
    renderBanner();
    await settleBannerToasts();

    expect(storageReads()).toBe(0);
    expect(screen.queryByTestId('workspace-storage-banner')).toBeNull();
  });

  test('gives way while the brain is full and returns once the brain has room', async () => {
    serve(FILES_OVER);
    control.space = brainRead(9_600_000_000);
    openCloudBrain();
    editBrainAsEditor();

    renderBanner();
    await waitFor(() => expect(usageReads()).toBe(1));
    await settleAnsweredReads(1);
    await waitFor(() => expect(screen.queryByTestId('workspace-storage-banner')).toBeNull());

    control.space = brainRead(7_000_000_000);
    act(() => refreshChannelReads(['capacity']));

    expect(await screen.findByTestId('workspace-storage-banner')).toBeTruthy();
    expect(usageReads()).toBe(2);
  });

  test('stays beside the warning while the brain is only near full', async () => {
    serve(FILES_OVER);
    control.space = brainRead(8_500_000_000);
    openCloudBrain();
    editBrainAsEditor();

    await openBanner();
    await waitFor(() => expect(usageReads()).toBe(1));
    await settleAnsweredReads(1);

    expect(screen.getByTestId('workspace-storage-banner')).toBeTruthy();
  });

  test('gives way to the full banner a refused save raises when the usage read failed, and returns once it clears', async () => {
    serve(FILES_OVER);
    openCloudBrain();
    editBrainAsEditor();
    await openBanner();
    await waitFor(() => expect(usageReads()).toBe(1));

    act(() => markDocRefusedForStorage('notes.md'));
    await waitFor(() => expect(screen.queryByTestId('workspace-storage-banner')).toBeNull());
    act(() => clearDocRefusedForStorage('notes.md'));
    expect(await screen.findByTestId('workspace-storage-banner')).toBeTruthy();
  });

  test('stays for a person who cannot edit the brain even after a refused save', async () => {
    serve(FILES_OVER);
    openCloudBrain();
    setBrowserBrainId(BRAIN_ID);
    bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
    const banner = await openBanner();

    act(() => markDocRefusedForStorage('notes.md'));
    await settleBannerToasts();

    expect(screen.getByTestId('workspace-storage-banner')).toBe(banner);
    expect(usageReads()).toBe(0);
  });
});

describe('dismissing the over-limit banner', () => {
  async function dismiss(): Promise<void> {
    await userEvent.click(closeToastButton(await openBanner()));
    await waitFor(() => expect(screen.queryByTestId('workspace-storage-banner')).toBeNull());
  }

  test('keeps it hidden across a reload while the same limits are over', async () => {
    serve(FILES_OVER);
    openCloudBrain();
    await dismiss();

    reload();
    serve(FILES_FURTHER_OVER);
    await expectNoBannerAfterRead();
  });

  test.each([
    {
      change: 'another limit goes over',
      next: BOTH_OVER,
      named: '2.5 GB of 2 GB of documents and 11.4 GB of 10 GB of assets.',
    },
    {
      change: 'the plan limits change',
      next: FILES_OVER_ON_MAX,
      named: '61 GB of 50 GB of assets',
    },
  ])('brings it back when $change', async ({ next, named }) => {
    serve(FILES_OVER);
    openCloudBrain();
    await dismiss();

    reload();
    serve(next);
    expect((await openBanner()).textContent).toContain(named);
  });
});

describe('the close-to-limit warning in a cloud brain', () => {
  test('names the limit that is at 90% or more and links to the workspace storage settings in a new tab', async () => {
    serve(FILES_NEAR);
    openCloudBrain();

    const banner = await openBanner();

    expect(banner.dataset.type).toBe('warning');
    expect(banner.textContent).toContain(
      'This workspace is close to its storage limit: 9.2 GB of 10 GB of assets.',
    );
    const link = screen.getByRole('link', { name: 'See storage' });
    expect(link).toHaveAttribute(
      'href',
      `${location.origin}/~/workspaces/${WORKSPACE_ID}/settings/storage`,
    );
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAccessibleDescription('Opens in a new tab');
  });

  test('names both limits when both are close, with the numbers written as the reader writes them', async () => {
    serve(BOTH_NEAR);
    openCloudBrain();
    onTestFinished(() => dynamicActivate('en'));

    const banner = await openBanner();
    expect(banner.textContent).toContain(
      'This workspace is close to its storage limits: 1.9 GB of 2 GB of documents and 9.2 GB of 10 GB of assets.',
    );
    await act(() => dynamicActivate('fr'));
    await waitFor(() => expect(banner.textContent).toContain('1,9 Go sur 2 Go de documents'));
    expect(banner.textContent).toContain('9,2 Go sur 10 Go de ressources');
  });

  test('stays hidden across a reload once dismissed while the same limit is close, and the over notice replaces it once the limit is passed', async () => {
    serve(FILES_NEAR);
    openCloudBrain();
    await userEvent.click(closeToastButton(await openBanner()));
    await waitFor(() => expect(screen.queryByTestId('workspace-storage-banner')).toBeNull());

    reload();
    serve(FILES_NEAR);
    await expectNoBannerAfterRead();

    reload();
    serve(FILES_OVER);
    expect((await openBanner()).textContent).toContain(
      'This workspace is over its storage plan: 11.4 GB of 10 GB of assets.',
    );
  });

  test('shows the warning after the over notice was dismissed and the workspace drops back under the limit', async () => {
    serve(FILES_OVER);
    openCloudBrain();
    await userEvent.click(closeToastButton(await openBanner()));

    reload();
    serve(FILES_NEAR);
    expect((await openBanner()).textContent).toContain(
      'This workspace is close to its storage limit: 9.2 GB of 10 GB of assets.',
    );

    reload();
    serve(FILES_OVER);
    expect((await openBanner()).textContent).toContain('11.4 GB of 10 GB of assets');
  });
});
