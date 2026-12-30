import { subscriptionRetryDelayMs } from '@inkeep/openknowledge-core/collaboration-reconnect';
import type { LocalBrains, LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import {
  focusManager,
  notifyManager,
  onlineManager,
  type QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useSyncExternalStore } from 'react';
import { assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { SidebarContent } from '@/components/ui/base-sidebar';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { ShellSidebar, ShellSidebarProvider } from '@/components/ui/shell-sidebar';
import { dynamicActivate } from '@/lib/activate-locale';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient, refreshReads } from '@/lib/data/query-client';
import {
  resetNamelessNumbersForTests,
  thisComputerBrainsReadOptions,
} from '@/lib/data/this-computer-brains';
import { isolatePath } from '@/lib/path-utils';
import { toast } from '@/lib/toast';
import { browserPoint, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { movePointerOnto, pressPointerOn } from '../../tests/foundation/native-pointer.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ShellDirection } from './ShellDirection';
import {
  sidebarBrainMenuButton,
  sidebarBrainRow,
  sidebarBrainRowLocator,
} from './shell-brain-tree.test-helper';
import { ThisMacBrainList, type ThisMacBrainListInputs } from './ThisMacBrainList';
import { ThisMacHomeScreen, type ThisMacHomeScreenInputs } from './ThisMacHomeScreen';
import { localBrain, THIS_MAC_HOME_PATH, thisMacHomeInputs } from './this-mac-home.test-helper';
import type { RevealBrainFolder } from './this-mac-home-inputs';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;

const RECONNECT_BUDGET_MS = subscriptionRetryDelayMs(0, 1) + 1_000;

const COULD_NOT_LOAD = "Brains couldn't be loaded.";

type ListAnswer = LocalBrains | Response;

interface DesktopWindow {
  readonly endpoint: LocalEndpointStandIn;
  readonly queries: QueryClient;
  listReads(): number;
  answer(next: (request: Request) => ListAnswer | Promise<ListAnswer>): void;
  answerBrains(brains: readonly LocalListedBrain[]): void;
  answerListFailure(): void;
}

function listFailure(): Response {
  const failed = publicApiErrorEnvelope(
    'INTERNAL_SERVER_ERROR',
    'This computer’s brains could not be listed.',
  );
  return new Response(failed.body, { status: failed.status, headers: failed.headers });
}

function openDesktopWindow(): DesktopWindow {
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs }));
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  let reads = 0;
  let answer: (request: Request) => ListAnswer | Promise<ListAnswer> = () => ({
    items: [],
    nextCursor: null,
  });
  endpoint.answerLocal('brains.list', (request) => {
    reads += 1;
    return answer(request);
  });
  return {
    endpoint,
    queries,
    listReads: () => reads,
    answer(next) {
      answer = next;
    },
    answerBrains(brains) {
      answer = () => ({ items: [...brains], nextCursor: null });
    },
    answerListFailure() {
      answer = listFailure;
    },
  };
}

function listInputs(
  overrides: Partial<Pick<ThisMacBrainListInputs, 'currentBrainId' | 'revealBrainFolder'>> = {},
) {
  return {
    currentBrainId: null,
    openBrain: vi.fn<(brainId: string, arrival?: { readonly focus: 'files' | 'stay' }) => void>(),
    openBrainSettings: vi.fn<(brainId: string) => void>(),
    deleteUnavailableBrain: vi.fn<(brainId: string) => void>(),
    openInNewWindow: vi.fn<(brainId: string) => void>(),
    revealBrainFolder: vi.fn<RevealBrainFolder>(async () => 'revealed'),
    platform: 'darwin',
    newBrain: vi.fn<() => void>(),
    ...overrides,
  } as const;
}

function homeInputs(): ThisMacHomeScreenInputs {
  const { brains: _list, ...inputs } = thisMacHomeInputs();
  return inputs;
}

function Sidebar({ children }: { children: ReactNode }) {
  return (
    <ShellSidebar aria-label="Workspace">
      <SidebarContent>{children}</SidebarContent>
    </ShellSidebar>
  );
}

function renderInWindow(
  queries: QueryClient,
  page: ReactNode,
  { sidebarOpen = true }: { sidebarOpen?: boolean } = {},
) {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <ShellSidebarProvider defaultOpen={sidebarOpen}>{page}</ShellSidebarProvider>
      ),
    }),
    history: createMemoryHistory({ initialEntries: [THIS_MAC_HOME_PATH] }),
    trailingSlash: 'preserve',
    scrollRestoration: false,
    defaultHashScrollIntoView: false,
    disableGlobalCatchBoundary: true,
  });
  return renderWithI18n(
    <QueryClientProvider client={queries}>
      <ShellDirection>
        <RouterProvider router={router} />
        <BaseToaster />
      </ShellDirection>
    </QueryClientProvider>,
  );
}

function renderList(
  desktop: DesktopWindow,
  inputs: ThisMacBrainListInputs,
  options?: { sidebarOpen?: boolean },
) {
  return renderInWindow(
    desktop.queries,
    <Sidebar>
      <ThisMacBrainList {...inputs} />
    </Sidebar>,
    options,
  );
}

function sidebar() {
  return within(screen.getByRole('navigation', { name: 'Workspace' }));
}

async function shownSidebar() {
  return within(await screen.findByRole('navigation', { name: 'Workspace' }));
}

function treeRoot(): ShadowRoot | null {
  return (
    document.querySelector('[data-slot="shell-project-tree"] file-tree-container')?.shadowRoot ??
    null
  );
}

function rows(): HTMLElement[] {
  return [
    ...(treeRoot()?.querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]') ?? []),
  ].sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
}

function rowNames(): string[] {
  return rows().map((row) => row.dataset.itemPath ?? '');
}

function currentRows(): string[] {
  return rows()
    .filter((row) => row.getAttribute('aria-selected') === 'true')
    .map((row) => row.dataset.itemPath ?? '');
}

function rowStates(): Record<
  string,
  { shown: string | null; heard: string | null; hovered: string }
> {
  return Object.fromEntries(
    rows().map((row) => {
      const shown =
        row.querySelector('[data-item-section="decoration"]')?.textContent?.trim() ?? '';
      return [
        row.dataset.itemPath ?? '',
        {
          shown: shown === '' ? null : shown,
          heard: row.getAttribute('aria-description'),
          hovered: row.title,
        },
      ];
    }),
  );
}

function refreshingMark() {
  return screen
    .getByRole('navigation', { name: 'Workspace' })
    .querySelector('[data-slot="shell-list-status"]');
}

function placeholderRows() {
  return within(sidebar().getByRole('list', { name: 'Loading brains' })).getAllByRole('listitem');
}

function cardNames() {
  return within(screen.getByRole('region', { name: 'Jump back in' }))
    .queryAllByRole('link')
    .map((link) => link.textContent);
}

async function pressHeaderAction(name: string) {
  await userEvent.hover(sidebar().getByText('Brains'));
  await userEvent.click(sidebar().getByRole('button', { name }));
}

async function eventStreamOpen(desktop: DesktopWindow, states: readonly string[] = ['open']) {
  await expect
    .poll(() => desktop.endpoint.connections.map(({ state }) => state), {
      timeout: RECONNECT_BUDGET_MS,
    })
    .toEqual(states);
}

async function waitForInitialBrainReads(desktop: DesktopWindow) {
  await eventStreamOpen(desktop);
  await expect.poll(() => desktop.listReads()).toBe(2);
  await expect
    .poll(
      () => desktop.queries.getQueryState(thisComputerBrainsReadOptions().queryKey)?.fetchStatus,
    )
    .toBe('idle');
}

function refusedConnection(): Promise<ListAnswer> {
  return Promise.reject(new TypeError('Failed to fetch'));
}

async function brainReadStateRendered() {
  await act(() => new Promise<void>((resolve) => notifyManager.schedule(resolve)));
}

async function failedReadRendered(desktop: DesktopWindow, failures: number) {
  await expect
    .poll(
      () =>
        desktop.queries.getQueryState(thisComputerBrainsReadOptions().queryKey)?.errorUpdateCount,
    )
    .toBe(failures);
  await brainReadStateRendered();
}

function recordNewAlerts(): Element[] {
  const alerts: Element[] = [];
  const observer = new MutationObserver((changes) => {
    for (const added of changes.flatMap(({ addedNodes }) => [...addedNodes]))
      if (added instanceof Element)
        alerts.push(
          ...(added.matches('[role="alert"]') ? [added] : []),
          ...added.querySelectorAll('[role="alert"]'),
        );
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return alerts;
}

async function showFailedListInBothPlaces() {
  const desktop = openDesktopWindow();
  desktop.answerListFailure();
  renderInWindow(
    desktop.queries,
    <>
      <Sidebar>
        <ThisMacBrainList {...listInputs()} />
      </Sidebar>
      <ThisMacHomeScreen {...homeInputs()} />
    </>,
  );
  await waitForInitialBrainReads(desktop);
  await failedReadRendered(desktop, 2);
  const places = { Home: page.getByRole('main'), Sidebar: page.getByRole('navigation') };
  await expect.element(places.Home.getByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
  await expect.element(places.Sidebar.getByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
  return { desktop, places };
}

const atlas = localBrain('brn_atlas', 'Atlas', { lastOpenedAt: '2026-11-14T10:00:00.000Z' });
const beta = localBrain('brn_beta', 'Beta', { lastOpenedAt: '2026-11-16T09:00:00.000Z' });
const cedar = localBrain('brn_cedar', 'Cedar');
const delta = localBrain('brn_delta', 'Delta', { lastOpenedAt: '2026-11-15T08:00:00.000Z' });
const echo = localBrain('brn_echo', 'Echo');

const work = localBrain('brn_work', 'Notes', { folder: '/Users/ana/work/Notes' });
const personal = localBrain('brn_personal', 'Notes', { folder: '/Users/ana/personal/Notes' });

const everyState = [
  localBrain('brn_importing', 'Importing', { availability: { kind: 'setting_up' } }),
  localBrain('brn_moved', 'Moved', {
    availability: { kind: 'unavailable', reason: 'folder-missing' },
  }),
  localBrain('brn_damaged', 'Damaged', {
    availability: { kind: 'unavailable', reason: 'damaged' },
  }),
  localBrain('brn_newer', 'Newer', {
    folder: null,
    availability: { kind: 'unavailable', reason: 'newer-version' },
  }),
  localBrain('brn_later', 'Later', {
    folder: null,
    availability: { kind: 'unavailable', reason: 'a-later-reason' },
  }),
  localBrain('brn_ready', 'Ready'),
  localBrain('brn_unanswered', 'Unanswered', { availability: { kind: 'unchecked' } }),
  localBrain('brn_stopped', 'Stopped', { availability: { kind: 'setup_incomplete' } }),
];

test('shows every brain this computer lists under Brains, the most recently opened first and the never-opened after them by name', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([echo, atlas, cedar, beta, delta]);

  renderList(desktop, listInputs());

  await expect.poll(rowNames).toEqual(['Beta', 'Delta', 'Atlas', 'Cedar', 'Echo']);
  expect(sidebar().getByText('Brains')).toBeVisible();
  expect(treeRoot()?.querySelector('[role="tree"]')?.getAttribute('aria-label')).toBe('Brains');
  await waitForInitialBrainReads(desktop);
  expect(desktop.listReads()).toBe(2);
});

function answeredInTwoPages(
  firstPage: readonly LocalListedBrain[],
  secondPage: () => ListAnswer | Promise<ListAnswer>,
): (request: Request) => ListAnswer | Promise<ListAnswer> {
  return (request) =>
    new URL(request.url).searchParams.get('cursor') === 'second-page'
      ? secondPage()
      : { items: [...firstPage], nextCursor: 'second-page' };
}

test('shows the brains of every page this computer answers, not only the first', async () => {
  const desktop = openDesktopWindow();
  desktop.answer(answeredInTwoPages([atlas], () => ({ items: [beta], nextCursor: null })));

  renderList(desktop, listInputs());

  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
});

async function listReadsSettled(desktop: DesktopWindow) {
  await eventStreamOpen(desktop);
  await expect
    .poll(
      () => desktop.queries.getQueryState(thisComputerBrainsReadOptions().queryKey)?.fetchStatus,
    )
    .toBe('idle');
}

test('a list whose later page gets no answer says the brains could not be loaded and offers Try again, instead of waiting on placeholders', async () => {
  const desktop = openDesktopWindow();
  desktop.answer(answeredInTwoPages([atlas], refusedConnection));

  renderList(desktop, listInputs());

  expect(await (await shownSidebar()).findByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
  await listReadsSettled(desktop);
  const readsBeforeRetry = desktop.listReads();
  desktop.answer(answeredInTwoPages([atlas], () => ({ items: [beta], nextCursor: null })));
  await userEvent.click(sidebar().getByRole('button', { name: 'Try again' }));

  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  expect(desktop.listReads()).toBe(readsBeforeRetry + 2);
});

test('a later page the background process refuses says the brains could not be loaded', async () => {
  const desktop = openDesktopWindow();
  desktop.answer(answeredInTwoPages([atlas], listFailure));

  renderList(desktop, listInputs());

  expect(await (await shownSidebar()).findByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
});

test('Home and the sidebar share each read of the list, and one change the background process reports makes one more read that updates both', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  renderInWindow(
    desktop.queries,
    <>
      <Sidebar>
        <ThisMacBrainList {...listInputs()} />
      </Sidebar>
      <ThisMacHomeScreen {...homeInputs()} />
    </>,
  );

  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas']));
  await waitForInitialBrainReads(desktop);
  expect(desktop.listReads()).toBe(2);

  desktop.answerBrains([atlas, beta, cedar]);
  desktop.endpoint.sendEvent('brains');

  await expect.poll(rowNames).toEqual(['Beta', 'Atlas', 'Cedar']);
  await waitFor(() => expect(cardNames()).toEqual(['Beta', 'Atlas', 'Cedar']));
  expect(desktop.listReads()).toBe(3);
});

const FOLDER_NOT_FOUND =
  "This brain's folder wasn't found. It may have been moved, renamed or deleted, or it may be on a drive or network share that isn't connected.";

test("a row says, in its Home card's words, when its brain is being set up or cannot be opened, and why it cannot be opened stands in its tooltip and is heard with the name", async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains(everyState);

  renderList(desktop, listInputs());

  const lastFolder = (brainId: string) =>
    `Last known folder ${isolatePath(`/Users/ana/Documents/${brainId}`)}`;
  const damaged = `This brain's local database is damaged.\n${lastFolder('brn_damaged')}`;
  const moved = `${FOLDER_NOT_FOUND}\n${lastFolder('brn_moved')}`;
  const newer =
    'This brain was saved by a newer version of OpenKnowledge. Updating OpenKnowledge may open it.';
  const later =
    "This version of OpenKnowledge doesn't recognize this brain's status. Updating OpenKnowledge may open it.";
  const states = {
    Damaged: {
      shown: 'Unavailable',
      heard: `Unavailable. ${damaged}`,
      hovered: `Damaged\n${damaged}`,
    },
    Importing: { shown: 'Setting up', heard: 'Setting up', hovered: 'Importing' },
    Later: { shown: 'Unavailable', heard: `Unavailable. ${later}`, hovered: `Later\n${later}` },
    Moved: { shown: 'Not found', heard: `Not found. ${moved}`, hovered: `Moved\n${moved}` },
    Newer: { shown: 'Unavailable', heard: `Unavailable. ${newer}`, hovered: `Newer\n${newer}` },
    Ready: { shown: null, heard: null, hovered: 'Ready' },
    Stopped: { shown: null, heard: null, hovered: 'Stopped' },
    Unanswered: { shown: null, heard: null, hovered: 'Unanswered' },
  };
  await expect.poll(rowStates).toEqual(states);

  await reportBrains(
    desktop,
    everyState.map((brain) =>
      brain.id === 'brn_damaged'
        ? { ...brain, availability: { kind: 'unavailable', reason: 'newer-version' } }
        : brain,
    ),
  );
  const changed = `${newer}\n${lastFolder('brn_damaged')}`;
  await expect.poll(rowStates).toEqual({
    ...states,
    Damaged: {
      shown: 'Unavailable',
      heard: `Unavailable. ${changed}`,
      hovered: `Damaged\n${changed}`,
    },
  });
});

const FIRST_NAMELESS = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const SECOND_NAMELESS = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

function nameless(brainId: string, lastOpenedAt: string | null = null) {
  return localBrain(brainId, brainId, {
    folder: null,
    lastOpenedAt,
    availability: { kind: 'unavailable', reason: 'damaged' },
  });
}

test('brains whose names nobody knows are named in words on the rows, on the cards and in the search, keep their numbers when one of them goes, and follow the language of the app', async () => {
  onTestFinished(resetNamelessNumbersForTests);
  const desktop = openDesktopWindow();
  desktop.answerBrains([nameless(FIRST_NAMELESS), atlas]);
  const inputs = listInputs();
  renderInWindow(
    desktop.queries,
    <>
      <Sidebar>
        <ThisMacBrainList {...inputs} />
      </Sidebar>
      <ThisMacHomeScreen {...homeInputs()} />
    </>,
  );
  await expect.poll(rowNames).toEqual(['Atlas', 'Unnamed brain']);
  await waitForInitialBrainReads(desktop);

  await reportBrains(desktop, [
    nameless(FIRST_NAMELESS),
    nameless(SECOND_NAMELESS, '2026-11-16T09:00:00.000Z'),
    atlas,
  ]);
  await expect.poll(rowNames).toEqual(['Brain 2 (unnamed)', 'Atlas', 'Brain 1 (unnamed)']);
  await waitFor(() =>
    expect(cardNames()).toEqual(['Brain 2 (unnamed)', 'Atlas', 'Brain 1 (unnamed)']),
  );
  await userEvent.click(sidebarBrainRowLocator('Brain 1 (unnamed)'));
  expect(inputs.openBrain).toHaveBeenCalledExactlyOnceWith(FIRST_NAMELESS, { focus: 'stay' });

  await pressHeaderAction('Find a brain');
  await userEvent.keyboard('unnamed');
  await expect.poll(rowNames).toEqual(['Brain 2 (unnamed)', 'Brain 1 (unnamed)']);
  await userEvent.keyboard('{Escape}');

  await reportBrains(desktop, [{ ...nameless(SECOND_NAMELESS), name: ' ' }, atlas]);
  await expect.poll(rowNames).toEqual(['Atlas', 'Brain 2 (unnamed)']);

  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('es'));
  await expect.poll(rowNames).toEqual(['Atlas', 'Cerebro 2 (sin nombre)']);
});

test('a click on any row opens its own brain, whatever state the brain is in, and no row is announced as unavailable to choose', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains(everyState);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toHaveLength(everyState.length);

  expect(rows().filter((row) => row.hasAttribute('aria-disabled'))).toEqual([]);
  for (const { name } of everyState) await userEvent.click(sidebarBrainRowLocator(name));

  expect(inputs.openBrain.mock.calls).toEqual(
    everyState.map(({ id: brainId }) => [brainId, { focus: 'stay' }]),
  );
});

async function reportBrains(desktop: DesktopWindow, brains: readonly LocalListedBrain[]) {
  const reads = desktop.listReads();
  desktop.answerBrains(brains);
  desktop.endpoint.sendEvent('brains');
  await expect.poll(() => desktop.listReads()).toBe(reads + 1);
  await expect
    .poll(
      () => desktop.queries.getQueryState(thisComputerBrainsReadOptions().queryKey)?.fetchStatus,
    )
    .toBe('idle');
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

const reopened = { lastOpenedAt: '2026-11-17T09:00:00.000Z' };
const twin = localBrain('brn_twin', 'Notes', { folder: null });
const otherTwin = localBrain('brn_other_twin', 'Notes', { folder: null });

const reorders = [
  {
    brains: 'brains with their own names',
    before: [beta, atlas],
    names: ['Beta', 'Atlas'],
    after: [{ ...atlas, ...reopened }, beta],
    namesAfter: ['Atlas', 'Beta'],
    nowFirst: 'brn_atlas',
  },
  {
    brains: 'brains told apart only by their place in the list',
    before: [twin, otherTwin],
    names: ['Notes (1)', 'Notes (2)'],
    after: [{ ...otherTwin, ...reopened }, twin],
    namesAfter: ['Notes (1)', 'Notes (2)'],
    nowFirst: 'brn_other_twin',
  },
];

test.each(reorders)(
  'a press on a row that shows another brain by its release opens neither, and the next click opens the brain it points at: $brains',
  async ({ before, names, after, namesAfter, nowFirst }) => {
    const desktop = openDesktopWindow();
    desktop.answerBrains(before);
    const inputs = listInputs();
    renderList(desktop, inputs);
    await expect.poll(rowNames).toEqual(names);
    await waitForInitialBrainReads(desktop);

    const release = await pressPointerOn(rows()[0]);
    await reportBrains(desktop, after);
    await expect.poll(rowNames).toEqual(namesAfter);
    await release();
    expect(inputs.openBrain).not.toHaveBeenCalled();

    await (await pressPointerOn(rows()[0]))();
    await expect.poll(() => inputs.openBrain.mock.calls).toEqual([[nowFirst, { focus: 'stay' }]]);

    rows()[1].focus();
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(() => inputs.openBrain.mock.calls.map(([brainId]) => brainId))
      .toEqual([nowFirst, after[1].id]);
  },
);

test.each([
  ...reorders.slice(1).map((reorder) => ({ ...reorder, pressed: 0 })),
  {
    brains: 'the pressed brain is gone from the top',
    before: [beta, atlas],
    names: ['Beta', 'Atlas'],
    pressed: 0,
    after: [atlas],
    namesAfter: ['Atlas'],
    nowFirst: 'brn_atlas',
  },
  {
    brains: 'the pressed brain is gone from the end, which moves the focus',
    before: [beta, atlas],
    names: ['Beta', 'Atlas'],
    pressed: 1,
    after: [beta],
    namesAfter: ['Beta'],
    nowFirst: 'brn_beta',
  },
])(
  'a held Space on a row that shows another brain by the time it comes up opens neither, and the next one opens the brain it points at: $brains',
  async ({ before, names, pressed, after, namesAfter, nowFirst }) => {
    const desktop = openDesktopWindow();
    desktop.answerBrains(before);
    const inputs = listInputs();
    renderList(desktop, inputs);
    await expect.poll(rowNames).toEqual(names);
    await waitForInitialBrainReads(desktop);
    onTestFinished(() => userEvent.keyboard('[/Space]'));

    rows()[pressed].focus();
    await userEvent.keyboard('[Space>]');
    await reportBrains(desktop, after);
    await expect.poll(rowNames).toEqual(namesAfter);
    await cdp().send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
      autoRepeat: true,
    });
    await userEvent.keyboard('[/Space]');
    expect(inputs.openBrain).not.toHaveBeenCalled();

    rows()[0].focus();
    await userEvent.keyboard('[Space]');
    await expect.poll(() => inputs.openBrain.mock.calls).toEqual([[nowFirst, { focus: 'stay' }]]);
  },
);

test.each([
  { ending: 'let go', letGoIn: window, openedBySpace: ['brn_beta'] },
  { ending: 'let go in another window', letGoIn: window.parent, openedBySpace: [] },
])(
  'Enter opens a brain after a Space on another one was $ending',
  async ({ letGoIn, openedBySpace }) => {
    const desktop = openDesktopWindow();
    desktop.answerBrains([beta, atlas]);
    const inputs = listInputs();
    renderList(desktop, inputs);
    await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
    onTestFinished(() => userEvent.keyboard('[/Space]'));
    onTestFinished(() => window.focus());

    rows()[0].focus();
    await userEvent.keyboard('[Space>]');
    letGoIn.focus();
    expect(document.hasFocus()).toBe(letGoIn === window);
    await cdp().send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
    });
    window.focus();
    rows()[1].focus();
    await userEvent.keyboard('{Enter}');

    await expect
      .poll(() => inputs.openBrain.mock.calls.map(([brainId]) => brainId))
      .toEqual([...openedBySpace, 'brn_atlas']);
  },
);

test.each(reorders)(
  'a press on the menu button of a row that shows another brain by its release opens no menu, and the button names and serves the brain it points at: $brains',
  async ({ before, names, after, namesAfter, nowFirst }) => {
    const desktop = openDesktopWindow();
    desktop.answerBrains(before);
    const inputs = listInputs();
    renderList(desktop, inputs);
    await expect.poll(rowNames).toEqual(names);
    await waitForInitialBrainReads(desktop);
    await movePointerOnto(rows()[0]);
    const button = await waitFor(sidebarBrainMenuButton);
    expect(button).toHaveAccessibleName(`More actions for ${before[0].name}`);

    const release = await pressPointerOn(button);
    await reportBrains(desktop, after);
    await expect.poll(rowNames).toEqual(namesAfter);
    await waitFor(() =>
      expect(sidebarBrainMenuButton()).toHaveAccessibleName(`More actions for ${after[0].name}`),
    );
    await release();
    expect(button).toHaveAttribute('aria-expanded', 'false');

    await (await pressPointerOn(sidebarBrainMenuButton()))();
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    expect(inputs.openBrainSettings.mock.calls).toEqual([[nowFirst]]);
  },
);

function activateAsFirefoxScreenReader(target: Element) {
  const pointerless = { bubbles: true, cancelable: true, composed: true, detail: 1 };
  for (const type of ['mousedown', 'mouseup', 'click'])
    target.dispatchEvent(new MouseEvent(type, pointerless));
}

test.each([
  {
    ending: 'let go on its own row',
    press: async (row: Element) => (await pressPointerOn(row))(),
    openedByPress: ['brn_beta'],
  },
  {
    ending: 'let go outside the list',
    press: async (row: Element) => (await pressPointerOn(row))(sidebar().getByText('Brains')),
    openedByPress: [],
  },
  {
    ending: 'cancelled by the browser',
    press: async (row: Element) => {
      const pressed = new Promise<PointerEvent>((resolve) =>
        window.addEventListener('pointerdown', resolve, { capture: true, once: true }),
      );
      await pressPointerOn(row);
      const { pointerId, pointerType } = await pressed;
      row.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          composed: true,
          pointerId,
          pointerType,
        }),
      );
    },
    openedByPress: [],
  },
])(
  'a screen reader in Firefox, which clicks without a pointer press, opens a row after a press on another one was $ending',
  async ({ press, openedByPress }) => {
    const desktop = openDesktopWindow();
    desktop.answerBrains([beta, atlas]);
    const inputs = listInputs();
    renderList(desktop, inputs);
    await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);

    await press(rows()[0]);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    activateAsFirefoxScreenReader(rows()[1]);

    await expect
      .poll(() => inputs.openBrain.mock.calls.map(([brainId]) => brainId))
      .toEqual([...openedByPress, 'brn_atlas']);
  },
);

test('a finger that slid off a row does not stop a click of another pointer on another row', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([beta, atlas]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);

  const { left, top } = rows()[0].getBoundingClientRect();
  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [browserPoint(left + 20, top + 5)],
  });
  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [browserPoint(left + 20, top + 300)],
  });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  rows()[1].dispatchEvent(
    new PointerEvent('click', {
      bubbles: true,
      cancelable: true,
      composed: true,
      detail: 1,
      pointerId: 0,
    }),
  );

  await expect
    .poll(() => inputs.openBrain.mock.calls.map(([brainId]) => brainId))
    .toEqual(['brn_atlas']);
});

test('a held tap on a row that shows another brain by its release opens neither, and the next tap opens the brain it points at', async ({
  signal,
}) => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([beta, atlas]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  await waitForInitialBrainReads(desktop);
  const clicked = new Promise((resolve) =>
    window.addEventListener('click', resolve, { capture: true, once: true, signal }),
  );

  await tapElementCenter(rows()[0], async () => {
    await reportBrains(desktop, [{ ...atlas, ...reopened }, beta]);
    await expect.poll(rowNames).toEqual(['Atlas', 'Beta']);
  });
  await clicked;
  expect(inputs.openBrain).not.toHaveBeenCalled();

  await tapElementCenter(rows()[0]);
  await expect.poll(() => inputs.openBrain.mock.calls).toEqual([['brn_atlas', { focus: 'stay' }]]);
});

test('a middle press on a row that shows another brain by its release opens no tab, and the next one opens the brain it points at', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([beta, atlas]);
  renderList(desktop, listInputs());
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  await waitForInitialBrainReads(desktop);
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => opened.mockRestore());

  const release = await pressPointerOn(rows()[0], 'middle');
  await reportBrains(desktop, [{ ...atlas, ...reopened }, beta]);
  await expect.poll(rowNames).toEqual(['Atlas', 'Beta']);
  await release();
  expect(opened).not.toHaveBeenCalled();
  await (await pressPointerOn(rows()[0], 'middle'))();

  await expect
    .poll(() => opened.mock.calls.map(([address]) => address))
    .toEqual([`${THIS_MAC_HOME_PATH}/brn_atlas/`]);
});

test('a slow click opens its brain when only the look of its row changed before the release', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([work]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toEqual(['Notes']);
  await waitForInitialBrainReads(desktop);

  const release = await pressPointerOn(rows()[0]);
  await reportBrains(desktop, [{ ...work, availability: { kind: 'setting_up' } }, personal]);
  await expect.poll(rowNames).toEqual(['Notes (work)', 'Notes (personal)']);
  await release();

  await expect.poll(() => inputs.openBrain.mock.calls).toEqual([['brn_work', { focus: 'stay' }]]);
});

test('Enter on any row opens its own brain, whatever state the brain is in, leaving focus where it is as Enter on a Cloud row does', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains(everyState);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toHaveLength(everyState.length);

  for (const { name } of everyState) {
    const row = sidebarBrainRow(name);
    row.focus();
    expect((row.getRootNode() as ShadowRoot).activeElement).toBe(row);
    await userEvent.keyboard('{Enter}');
  }

  expect(inputs.openBrain.mock.calls).toEqual(
    everyState.map(({ id: brainId }) => [brainId, { focus: 'stay' }]),
  );
});

test("a row opened in a new window, as a Cloud row is, opens its brain's address there and not in this window", async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toEqual(['Atlas']);
  const opened = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => opened.mockRestore());

  await userEvent.click(sidebarBrainRowLocator('Atlas'), { modifiers: ['ControlOrMeta'] });

  expect(opened).toHaveBeenCalledExactlyOnceWith(
    `${THIS_MAC_HOME_PATH}/brn_atlas/`,
    '_blank',
    'noopener',
  );
  expect(inputs.openBrain).not.toHaveBeenCalled();
});

test('the brain the window shows is the current row, choosing it opens nothing, and once the window shows no brain no row is current', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const inputs = listInputs({ currentBrainId: atlas.id });
  let current: string | null = atlas.id;
  const listeners = new Set<() => void>();
  function RoutedList() {
    const currentBrainId = useSyncExternalStore(
      (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      () => current,
    );
    return <ThisMacBrainList {...inputs} currentBrainId={currentBrainId} />;
  }
  renderInWindow(
    desktop.queries,
    <Sidebar>
      <RoutedList />
    </Sidebar>,
  );

  await expect.poll(currentRows).toEqual(['Atlas']);
  await userEvent.click(sidebarBrainRowLocator('Atlas'));
  expect(inputs.openBrain).not.toHaveBeenCalled();
  expect(currentRows()).toEqual(['Atlas']);

  act(() => {
    current = null;
    for (const listener of listeners) listener();
  });

  await expect.poll(currentRows).toEqual([]);
  expect(rowNames()).toEqual(['Beta', 'Atlas']);
});

test("a pick that leaves the window's brain as it was leaves that brain the current row, and the same row can be picked again", async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const inputs = listInputs({ currentBrainId: atlas.id });
  renderList(desktop, inputs);
  await expect.poll(currentRows).toEqual(['Atlas']);

  await userEvent.click(sidebarBrainRowLocator('Beta'));
  expect(inputs.openBrain).toHaveBeenCalledExactlyOnceWith('brn_beta', { focus: 'stay' });
  await expect.poll(currentRows).toEqual(['Atlas']);

  await userEvent.click(sidebarBrainRowLocator('Beta'));
  expect(inputs.openBrain.mock.calls).toEqual([
    ['brn_beta', { focus: 'stay' }],
    ['brn_beta', { focus: 'stay' }],
  ]);
  await expect.poll(currentRows).toEqual(['Atlas']);
});

test('two brains that share a name both show, told apart by the folder that holds each, with the whole folder on hover, and each opens its own brain', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([work, personal]);
  const inputs = listInputs();
  renderList(desktop, inputs);

  await expect.poll(rowNames).toEqual(['Notes (work)', 'Notes (personal)']);
  await waitFor(() =>
    expect(rows().map((row) => row.title)).toEqual([
      'Notes (/Users/ana/work/Notes)',
      'Notes (/Users/ana/personal/Notes)',
    ]),
  );
  await userEvent.click(sidebarBrainRowLocator('Notes (personal)'));
  await userEvent.click(sidebarBrainRowLocator('Notes (work)'));

  expect(inputs.openBrain.mock.calls).toEqual([
    ['brn_personal', { focus: 'stay' }],
    ['brn_work', { focus: 'stay' }],
  ]);
});

test('Find a brain shows only the rows whose name matches what is typed, and leaving find shows them all again', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta, cedar]);
  renderList(desktop, listInputs());
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas', 'Cedar']);

  await pressHeaderAction('Find a brain');
  await userEvent.keyboard('ced');

  await expect.poll(rowNames).toEqual(['Cedar']);
  await userEvent.keyboard('{Escape}');
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas', 'Cedar']);
});

test('Enter on a row found with Find a brain opens its brain and asks for focus in its files, as on a Cloud row', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta, cedar]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas', 'Cedar']);

  await pressHeaderAction('Find a brain');
  await userEvent.keyboard('ced');
  await expect.poll(rowNames).toEqual(['Cedar']);
  await userEvent.keyboard('{Enter}');

  expect(inputs.openBrain).toHaveBeenCalledExactlyOnceWith('brn_cedar', { focus: 'files' });
});

test('opening a matching This Mac row menu restores all brains and offers its four actions', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  await pressHeaderAction('Find a brain');
  const search = page.getByRole('textbox', { name: 'Find a brain' });
  await expect.poll(() => search.element().matches(':focus')).toBe(true);
  await userEvent.keyboard('Atl');
  await expect.poll(rowNames).toEqual(['Atlas']);

  await userEvent.hover(sidebarBrainRowLocator('Atlas'));

  const button = await waitFor(sidebarBrainMenuButton);
  expect(button).toHaveAccessibleName('More actions for Atlas');
  expect(button).toBeVisible();
  expect(search.element().matches(':focus')).toBe(true);
  await userEvent.click(button);
  const menu = await screen.findByRole('menu');
  await waitFor(() => expect(menu).toHaveFocus());
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  expect(sidebar().getByRole('button', { name: 'Find a brain' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(['Settings', 'Reveal in Finder', 'Copy path', 'Open in New Window']);
  expect(within(menu).getAllByRole('separator')).toHaveLength(2);
  expect(inputs.openBrain).not.toHaveBeenCalled();
});

test('Open in New Window stays on one line in a brain row menu', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  renderList(desktop, listInputs());
  await userEvent.click(sidebarBrainRowLocator('Atlas'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  await document.fonts.ready;
  const label = 'Open in New Window';
  const menuItem = within(menu).getByRole('menuitem', { name: label });
  const labelText = document.createTreeWalker(menuItem, NodeFilter.SHOW_TEXT).nextNode();
  if (labelText === null) throw new Error(`Missing label text for "${label}"`);
  const labelRange = document.createRange();
  labelRange.selectNodeContents(labelText);

  expect(labelRange.toString()).toBe(label);
  expect(labelRange.getClientRects()).toHaveLength(1);
});

test('right-clicking a row opens the same menu without opening a brain', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  const row = sidebarBrainRowLocator('Beta');

  await userEvent.click(row, { button: 'right' });

  const menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(['Settings', 'Reveal in Finder', 'Copy path', 'Open in New Window']);
  expect(inputs.openBrain).not.toHaveBeenCalled();
});

test.each([
  { item: 'Open in New Window', action: 'openInNewWindow' },
  { item: 'Settings', action: 'openBrainSettings' },
] as const)(
  '$item from the row menu acts on that brain and closes without opening it',
  async ({ item, action }) => {
    const desktop = openDesktopWindow();
    desktop.answerBrains([atlas, beta]);
    const inputs = listInputs();
    renderList(desktop, inputs);
    const row = sidebarBrainRowLocator('Beta');
    await userEvent.click(row, { button: 'right' });
    const menu = await screen.findByRole('menu');

    await userEvent.click(within(menu).getByRole('menuitem', { name: item }));

    expect(inputs[action]).toHaveBeenCalledExactlyOnceWith(beta.id);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(inputs.openBrain).not.toHaveBeenCalled();
  },
);

test('Reveal in Finder from a row reveals that brain and reports when its folder cannot be found', async () => {
  onTestFinished(() => toast.clearAll());
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const revealBrainFolder = vi
    .fn<RevealBrainFolder>()
    .mockResolvedValueOnce('revealed')
    .mockResolvedValueOnce('not-found');
  const inputs = listInputs({ revealBrainFolder });
  renderList(desktop, inputs);
  const row = sidebarBrainRowLocator('Beta');
  await userEvent.click(row, { button: 'right' });
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(shownNotices()).toEqual([]);

  await userEvent.click(row, { button: 'right' });
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Reveal in Finder' }));

  expect(revealBrainFolder.mock.calls).toEqual([[beta.id], [beta.id]]);
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  await waitFor(() =>
    expect(shownNotices()).toEqual([
      { type: 'error', title: "Couldn't find the folder for Beta.", description: null },
    ]),
  );
  expect(inputs.openBrain).not.toHaveBeenCalled();
});

test('Copy path from a row copies that brain folder and closes the menu', async () => {
  onTestFinished(() => toast.clearAll());
  await commands.writeSystemClipboard('Copied earlier');
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  const row = sidebarBrainRowLocator('Beta');
  await userEvent.click(row, { button: 'right' });

  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy path' }));

  await waitFor(() =>
    expect(shownNotices()).toEqual([
      { type: 'success', title: 'Full path copied', description: beta.folder },
    ]),
  );
  expect((await commands.readSystemClipboard()).text).toBe(beta.folder);
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(inputs.openBrain).not.toHaveBeenCalled();
});

test('a row whose folder cannot be found offers Copy path and Delete brain', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([
    atlas,
    localBrain('brn_missing', 'Missing', {
      availability: { kind: 'unavailable', reason: 'folder-missing' },
    }),
  ]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  const row = sidebarBrainRowLocator('Missing');

  await userEvent.click(row, { button: 'right' });

  const menu = await screen.findByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map((item) => item.textContent),
  ).toEqual(['Copy path', 'Delete brain']);
  expect(within(menu).queryAllByRole('separator')).toHaveLength(1);

  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delete brain' }));

  expect(inputs.deleteUnavailableBrain).toHaveBeenCalledExactlyOnceWith(
    'brn_missing',
    'folder-missing',
    expect.any(Function),
  );
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
});

test('Shift+F10 on a focused row opens its menu and keyboard selection opens its settings', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  const inputs = listInputs();
  renderList(desktop, inputs);
  const row = await waitFor(() => sidebarBrainRow('Beta'));
  row.focus();
  expect((row.getRootNode() as ShadowRoot).activeElement).toBe(row);

  await userEvent.keyboard('{Shift>}{F10}{/Shift}');

  const menu = await screen.findByRole('menu');
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  await userEvent.keyboard('{Home}');
  expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Settings' }));
  await userEvent.keyboard('{Enter}');
  expect(inputs.openBrainSettings).toHaveBeenCalledExactlyOnceWith(beta.id);
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(inputs.openBrain).not.toHaveBeenCalled();
});

test('shows placeholder rows until the first answer, offering New brain and not Find a brain, and New brain asks once per press', async () => {
  const desktop = openDesktopWindow();
  const first = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => first.promise);
  const inputs = listInputs();
  renderList(desktop, inputs);

  await expect.poll(() => desktop.listReads()).toBe(1);
  expect(placeholderRows()).toHaveLength(3);
  expect(sidebar().queryByRole('button', { name: 'Find a brain' })).toBeNull();
  await pressHeaderAction('New brain');
  await pressHeaderAction('New brain');
  expect(inputs.newBrain.mock.calls).toEqual([[], []]);

  first.resolve({ items: [atlas], nextCursor: null });
  await expect.poll(rowNames).toEqual(['Atlas']);
  expect(sidebar().queryByRole('list', { name: 'Loading brains' })).toBeNull();
});

test('keeps the placeholder rows, with no failure, while the background process serves nothing yet, and shows the list once it serves', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  desktop.endpoint.holdNoneYet();
  renderList(desktop, listInputs());

  expect(await (await shownSidebar()).findByRole('list', { name: 'Loading brains' })).toBeVisible();
  expect(desktop.listReads()).toBe(0);
  expect(sidebar().queryByRole('alert')).toBeNull();

  desktop.endpoint.serve();

  await expect.poll(rowNames, { timeout: RECONNECT_BUDGET_MS }).toEqual(['Atlas']);
  await waitForInitialBrainReads(desktop);
  expect(desktop.listReads()).toBe(2);
});

test('keeps the placeholder rows, with no failure, when a read it sent gets no answer because the connection fails, and shows the list once the background process answers again', async () => {
  const desktop = openDesktopWindow();
  desktop.answer(refusedConnection);
  renderList(desktop, listInputs());
  await failedReadRendered(desktop, 2);

  expect(desktop.listReads()).toBe(2);
  expect(placeholderRows()).toHaveLength(3);
  expect(sidebar().queryByRole('alert')).toBeNull();

  desktop.answerBrains([atlas]);
  await eventStreamOpen(desktop);
  desktop.endpoint.dropEvents();
  await eventStreamOpen(desktop, ['closed', 'open']);

  await expect.poll(rowNames, { timeout: RECONNECT_BUDGET_MS }).toEqual(['Atlas']);
});

test('the sidebar leaves the brain list clear when the background process needs attention before the first answer', async () => {
  const desktop = openDesktopWindow();
  desktop.endpoint.holdNoneYet();
  desktop.endpoint.setBackgroundHostStatus('connecting');
  renderList(desktop, listInputs());
  expect(await (await shownSidebar()).findByRole('list', { name: 'Loading brains' })).toBeVisible();

  await act(async () => desktop.endpoint.setBackgroundHostStatus('could-not-start'));

  expect(sidebar().queryByRole('list', { name: 'Loading brains' })).toBeNull();
  expect(sidebar().queryByText('No brains yet.')).toBeNull();
});

test('the sidebar keeps the listed brains when an outage replaces a populated Home', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas]);
  renderInWindow(
    desktop.queries,
    <>
      <Sidebar>
        <ThisMacBrainList {...listInputs()} />
      </Sidebar>
      <ThisMacHomeScreen {...homeInputs()} />
    </>,
  );
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  await expect.poll(rowNames).toEqual(['Atlas']);

  act(() => desktop.endpoint.setBackgroundHostStatus('could-not-start'));

  expect(
    await screen.findByRole('heading', {
      name: "Can't open a brain on this computer right now",
    }),
  ).toBeVisible();
  expect(rowNames()).toEqual(['Atlas']);
  expect(sidebar().queryByRole('list', { name: 'Loading brains' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Jump back in' })).toBeNull();
});

test('a failed read with no list says the brains could not be loaded, as Home does, and Try again reads again, keeping that shown until the answer', async () => {
  const desktop = openDesktopWindow();
  desktop.answerListFailure();
  const inputs = listInputs();
  renderInWindow(
    desktop.queries,
    <>
      <Sidebar>
        <ThisMacBrainList {...inputs} />
      </Sidebar>
      <ThisMacHomeScreen {...homeInputs()} />
    </>,
  );

  expect(await (await shownSidebar()).findByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
  expect(
    within(screen.getByRole('region', { name: 'Jump back in' })).getByRole('alert'),
  ).toHaveTextContent(COULD_NOT_LOAD);
  expect(sidebar().getByRole('button', { name: 'New brain' })).toBeInTheDocument();

  await waitForInitialBrainReads(desktop);
  await failedReadRendered(desktop, 2);
  const newAlerts = recordNewAlerts();
  const retry = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => retry.promise);
  await userEvent.click(sidebar().getByRole('button', { name: 'Try again' }));
  await expect.poll(() => desktop.listReads()).toBe(3);
  expect(sidebar().getByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);

  retry.resolve({ items: [atlas], nextCursor: null });

  await expect.poll(rowNames).toEqual(['Atlas']);
  await waitFor(() => expect(cardNames()).toEqual(['Atlas']));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(newAlerts).toHaveLength(0);
});

test.for([
  { pressed: 'Home', other: 'Sidebar' },
  { pressed: 'Sidebar', other: 'Home' },
] as const)(
  '$pressed repeats the alert once for each press there that fails and keeps focus on Try again, and $other keeps its alert',
  async ({ pressed, other }) => {
    const { desktop, places } = await showFailedListInBothPlaces();
    const alert = places[pressed].getByRole('alert');
    const first = alert.element();
    const otherAlert = places[other].getByRole('alert').element();
    const retry = places[pressed].getByRole('button', { name: 'Try again' }).element();
    retry.focus();
    expect(retry).toHaveFocus();
    const newAlerts = recordNewAlerts();

    const answer = Promise.withResolvers<ListAnswer>();
    desktop.answer(() => answer.promise);
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => desktop.listReads()).toBe(3);
    await brainReadStateRendered();
    expect(retry).toHaveFocus();
    expect(alert.element()).toBe(first);

    answer.resolve(listFailure());
    await failedReadRendered(desktop, 3);
    await expect.poll(() => alert.element()).not.toBe(first);
    expect(retry).toHaveFocus();
    expect(alert.element()).toHaveTextContent(COULD_NOT_LOAD);
    expect(newAlerts).toHaveLength(1);

    const second = alert.element();
    desktop.answerListFailure();
    await userEvent.keyboard('{Enter}');
    await failedReadRendered(desktop, 4);
    await expect.poll(() => alert.element()).not.toBe(second);
    expect(retry).toHaveFocus();
    expect(places[other].getByRole('alert').element()).toBe(otherAlert);
    expect(newAlerts).toHaveLength(2);
  },
);

test('a read that fails without a press leaves the alerts on Home and in the sidebar as they are', async () => {
  const { desktop, places } = await showFailedListInBothPlaces();
  const alerts = [places.Home, places.Sidebar].map((place) => place.getByRole('alert'));
  const shown = alerts.map((alert) => alert.element());
  const newAlerts = recordNewAlerts();

  desktop.endpoint.sendEvent('brains');
  await failedReadRendered(desktop, 3);
  onTestFinished(() => focusManager.setFocused(undefined));
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await failedReadRendered(desktop, 4);

  expect(newAlerts).toHaveLength(0);
  for (const [index, alert] of alerts.entries()) expect(alert.element()).toBe(shown[index]);
});

test('a retry that a newer read replaces puts up no new alert before that read loads the brains', async () => {
  const { desktop, places } = await showFailedListInBothPlaces();
  const newAlerts = recordNewAlerts();
  const replaced = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => replaced.promise);
  await places.Sidebar.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => desktop.listReads()).toBe(3);

  const newer = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => newer.promise);
  refreshReads(desktop.queries, [thisComputerBrainsReadOptions().queryKey]);
  await expect.poll(() => desktop.listReads()).toBe(4);
  await brainReadStateRendered();
  await expect.element(places.Sidebar.getByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
  newer.resolve({ items: [atlas], nextCursor: null });

  await expect.poll(rowNames).toEqual(['Atlas']);
  expect(newAlerts).toHaveLength(0);
});

test('a retry that gets no answer goes back to the placeholders without a new alert first', async () => {
  const { desktop, places } = await showFailedListInBothPlaces();
  const newAlerts = recordNewAlerts();

  desktop.answer(refusedConnection);
  await places.Sidebar.getByRole('button', { name: 'Try again' }).click();
  await failedReadRendered(desktop, 3);

  await expect.poll(() => screen.queryAllByRole('alert')).toHaveLength(0);
  expect(placeholderRows()).toHaveLength(3);
  expect(newAlerts).toHaveLength(0);
});

test('keeps focus on the Brains label after a keyboard retry loads this computer’s brains', async () => {
  const desktop = openDesktopWindow();
  desktop.answerListFailure();
  renderList(desktop, listInputs());

  const navigation = page.getByRole('navigation', { name: 'Workspace' });
  await expect.element(navigation.getByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);
  await waitForInitialBrainReads(desktop);
  const retry = navigation.getByRole('button', { name: 'Try again' });
  await expect.element(retry).toBeEnabled();
  retry.element().focus();
  await expect.element(retry).toHaveFocus();

  desktop.answerBrains([atlas]);
  await userEvent.keyboard('{Enter}');
  await expect.element(sidebarBrainRowLocator('Atlas')).toBeVisible();
  const groupLabel = navigation
    .getByText('Brains', { exact: true })
    .element()
    .closest('[data-slot="sidebar-group-label"]');
  assert.isNotNull(groupLabel);
  const label = page.elementLocator(groupLabel);
  await expect.element(label).toHaveFocus();

  await userEvent.unhover(document.body);
  expect(navigation.element().matches(':hover')).toBe(false);
  await userEvent.tab();
  const findBrain = navigation.getByRole('button', { name: 'Find a brain' });
  await expect.element(findBrain).toHaveFocus();
  await expect.element(findBrain).toHaveStyle({ opacity: '1' });
  await label.click();
  expect(label.element()).not.toHaveFocus();
});

test('while the list is read again its header shows the quiet refreshing mark, and when that read fails it keeps the rows it shows, with no mark and no message', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([atlas, beta]);
  renderList(desktop, listInputs());
  await expect.poll(rowNames).toEqual(['Beta', 'Atlas']);
  await waitForInitialBrainReads(desktop);
  const later = Promise.withResolvers<ListAnswer>();
  desktop.answer(() => later.promise);

  desktop.endpoint.sendEvent('brains');
  await expect.poll(refreshingMark).not.toBeNull();
  later.resolve(listFailure());
  await failedReadRendered(desktop, 1);

  expect(desktop.listReads()).toBe(3);
  expect(rowNames()).toEqual(['Beta', 'Atlas']);
  expect(sidebar().queryByRole('alert')).toBeNull();
  expect(refreshingMark()).toBeNull();
});

test('an empty list says there are no brains yet, with New brain and without Find a brain', async () => {
  const desktop = openDesktopWindow();
  desktop.answerBrains([]);
  const inputs = listInputs();
  renderList(desktop, inputs);

  expect(await (await shownSidebar()).findByText('No brains yet.')).toBeVisible();
  expect(sidebar().queryByRole('button', { name: 'Find a brain' })).toBeNull();
  await userEvent.click(sidebar().getByRole('button', { name: 'New brain' }));
  expect(inputs.newBrain).toHaveBeenCalledExactlyOnceWith();
});

test('with the browser offline, the list says nothing of being offline and a failed read still says the brains could not be loaded', async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  onlineManager.setOnline(false);
  const desktop = openDesktopWindow();
  desktop.answerListFailure();
  renderList(desktop, listInputs());

  expect(await (await shownSidebar()).findByRole('alert')).toHaveTextContent(COULD_NOT_LOAD);

  await waitForInitialBrainReads(desktop);
  desktop.answerBrains([atlas]);
  await userEvent.click(sidebar().getByRole('button', { name: 'Try again' }));

  await expect.poll(rowNames).toEqual(['Atlas']);
  expect(sidebar().getByRole('button', { name: 'New brain' })).toBeInTheDocument();
  expect(sidebar().queryByText('Offline')).toBeNull();
});
