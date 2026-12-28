import type {
  BackgroundHostStatus,
  OkWindowsTerminalShellsResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Command, CommandList } from '@/components/ui/command';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { brainDocumentSocket } from './desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './desktop-window/brain-server-stand-in.test-helper';
import {
  type DesktopWindowOptions,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';
import { terminalPaneAnswers } from './desktop-window/terminal-pane-answers.test-helper';
import { OFFERED_WHATEVER_THE_PAGE_STATE, PaletteSettings } from './palette-settings';
import {
  EVERY_VOWEL,
  misplacedHits,
  paletteAndSearchDifferences,
} from './settings-search.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const LOCAL_BRAIN = { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) } as const;

interface BackgroundHost {
  readonly status: BackgroundHostStatus;
  readonly offersStartAtLogin?: boolean;
  readonly startAtLoginNeedsNewerMacOS?: boolean;
}

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

async function openLocalBrainSettings() {
  const desktop = await openLocalBrain({ status: 'running' });
  await desktop.router.navigate({ href: `/this-device/${BRAIN_ID}/?settings=preferences` });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  await screen.findByRole('heading', { name: 'Files and links' });
  return desktop;
}

async function openLocalBrain(
  host: BackgroundHost,
  desktopWindow: Pick<DesktopWindowOptions, 'members' | 'terminal'> = {},
) {
  const brain = { WebSocket: brainDocumentSocket('A note in this brain.') };
  serveBrainToThePage(brain);
  const fake = installSettingsApi({});
  onTestFinished(() => fake.uninstall());
  const desktop = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
    answers: { open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }) },
    ...desktopWindow,
    prepare(endpoint) {
      signedOutThisComputer(endpoint, brain);
      endpoint.setBackgroundHostStatus(host.status);
      if (host.offersStartAtLogin === false) endpoint.serve({ offersStartAtLogin: false });
      Object.assign(endpoint.inputs.backgroundHost, {
        startAtLoginNeedsNewerMacOS: host.startAtLoginNeedsNewerMacOS,
      });
      const localFetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation((url, init) =>
        new URL(url).origin === BRAIN_SERVER && new URL(url).pathname.endsWith('/settings')
          ? fetch(url, init)
          : localFetch(url, init),
      );
    },
  });
  await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
  return desktop;
}

test('typing spell in the palette lists Check spelling while typing with its trail, and choosing one opens its page with it in view', async () => {
  const desktop = await openLocalBrain({ status: 'running' });
  const search = page.getByRole('banner').getByRole('button', { name: SEARCH_NAME });
  await expect.element(search).toBeEnabled();
  await search.click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(palette).toBeVisible();

  await palette.getByRole('combobox').fill('spell');

  const check = palette.getByRole('option', {
    name: /Check spelling while typing.*This Mac › Spelling/,
  });
  await expect.element(check).toBeVisible();

  await check.click();

  await desktop.shownAt('/~/account/spelling');
  await expect.element(palette).not.toBeInTheDocument();
  const row = await screen.findByRole('switch', { name: 'Check spelling while typing' });
  await expect
    .poll(() => {
      const box = row.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= window.innerHeight;
    })
    .toBe(true);
});

const GIT_BASH_FOUND: OkWindowsTerminalShellsResult = {
  shells: [
    { shell: 'pwsh', status: 'not-found' },
    { shell: 'windows_powershell', status: 'found' },
    { shell: 'cmd', status: 'found' },
    { shell: 'git_bash', status: 'found' },
  ],
};

test('on a Windows PC typing shell or Git Bash in the palette lists Terminal shell under This PC, and choosing it opens Agent connections with the control in view', async () => {
  const desktop = await openLocalBrain(
    { status: 'running' },
    {
      members: { platform: 'win32' },
      terminal: { ...terminalPaneAnswers(), windowsShells: async () => GIT_BASH_FOUND },
    },
  );
  const search = page.getByRole('banner').getByRole('button', { name: SEARCH_NAME });
  await expect.element(search).toBeEnabled();
  await search.click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(palette).toBeVisible();

  const terminalShell = palette.getByRole('option', {
    name: /Terminal shell.*This PC › Agent connections/,
  });
  await palette.getByRole('combobox').fill('shell');
  await expect.element(terminalShell).toBeVisible();
  await palette.getByRole('combobox').fill('no such setting');
  await expect.element(terminalShell).not.toBeInTheDocument();
  await palette.getByRole('combobox').fill('Git Bash');
  await expect.element(terminalShell).toBeVisible();

  await terminalShell.click();

  await desktop.shownAt('/~/account/agent-connections');
  await expect.element(palette).not.toBeInTheDocument();
  const row = await screen.findByRole('combobox', { name: 'Terminal shell' });
  await expect
    .poll(() => {
      const box = row.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= window.innerHeight;
    })
    .toBe(true);
});

test("a local brain's search finds only brain settings, each on the page its search entry declares", async () => {
  await openLocalBrainSettings();

  const { pages, misplaced } = await misplacedHits(EVERY_VOWEL, ['project/folder-sync']);

  expect(misplaced).toEqual([]);
  expect(new Set([...pages].map((page) => page.split('/')[0]))).toEqual(new Set(['project']));
});

const HOSTS = [
  { name: 'whose background host is running', status: 'running', queries: EVERY_VOWEL },
  {
    name: 'whose background host could not start',
    status: 'could-not-start',
    queries: ['a'],
  },
  {
    name: 'that cannot start at login',
    status: 'running',
    offersStartAtLogin: false,
    queries: ['a'],
  },
  {
    name: 'whose macOS cannot start the app at login',
    status: 'running',
    offersStartAtLogin: false,
    startAtLoginNeedsNewerMacOS: true,
    queries: ['a'],
  },
] as const satisfies readonly (BackgroundHost & {
  readonly name: string;
  readonly queries: readonly string[];
})[];

test.each(HOSTS)(
  'for a local brain on a Mac $name, the palette offers exactly the settings the brain and account Settings searches find',
  async (host) => {
    const desktop = await openLocalBrain(host);

    const differences = await paletteAndSearchDifferences({
      queries: host.queries,
      offeredWhateverThePageState: OFFERED_WHATEVER_THE_PAGE_STATE,
      loadingInThisFixture: ['project/folder-sync'],
      paletteReadFilter: { queryKey: SIGNED_IN_SESSION_KEY, exact: true },
      searches: [
        {
          layers: ['project'],
          open: async () => {
            await desktop.router.navigate({
              href: `/this-device/${BRAIN_ID}/?settings=preferences`,
            });
            await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
            await screen.findByRole('heading', { name: 'Files and links' });
          },
        },
        {
          layers: ['account', 'device'],
          open: async () => {
            await desktop.router.navigate({ href: '/~/account/appearance' });
            await desktop.shownAt('/~/account/appearance');
            await screen.findByRole('heading', { level: 1, name: 'Appearance and editing' });
          },
        },
      ],
    });

    expect(differences, differences.join('\n')).toEqual([]);
  },
);

test('the palette lists Agent config files once, and choosing it opens Folder sync', async () => {
  const desktop = await openLocalBrain({ status: 'running' });
  await page.getByRole('banner').getByRole('button', { name: SEARCH_NAME }).click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByRole('combobox').fill('agent config files');
  const option = palette.getByRole('option', { name: /Agent config files.*Folder sync/ });
  await expect.element(option.first()).toBeVisible();
  expect(option.elements()).toHaveLength(1);
  await option.click();
  await expect
    .poll(() => desktop.router.state.location.search)
    .toMatchObject({ settings: 'folder-sync' });
});

test('Delete brain in a ready local brain goes to General', async () => {
  const desktop = await openLocalBrain({ status: 'running' });
  await page.getByRole('banner').getByRole('button', { name: SEARCH_NAME }).click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByRole('combobox').fill('delete brain');
  const option = palette.getByRole('option', { name: /Delete brain.*Brain › General/ });
  await expect.element(option).toBeVisible();
  await option.click();
  await expect
    .poll(() => desktop.router.state.location.search)
    .toMatchObject({ settings: 'general' });
  await expect.element(palette).not.toBeInTheDocument();
});

test.each(['unopened', 'no bridge', 'another search scope', 'ready'])(
  'local settings offered in the palette with %s',
  async (state) => {
    const desktop =
      state === 'unopened'
        ? await openDesktopWindow({
            windowKind: 'main',
            startTarget: { kind: 'brain', brain: LOCAL_BRAIN },
            answers: {
              open: () => ({
                kind: 'failed',
                failure: {
                  kind: 'cannot-open',
                  message: 'Unavailable',
                  unopenableCause: 'damaged',
                },
              }),
            },
            prepare: (endpoint) => signedOutThisComputer(endpoint),
          })
        : await openLocalBrain({ status: 'running' });
    await desktop.shownAt(`/this-device/${BRAIN_ID}/`);
    if (state === 'unopened')
      await expect.element(page.getByRole('button', { name: 'Delete brain' })).toBeVisible();
    else
      await expect
        .element(page.getByRole('banner').getByRole('button', { name: SEARCH_NAME }))
        .toBeEnabled();
    if (state === 'no bridge') {
      const bridge = window.okDesktop;
      if (!bridge) throw new Error('Expected desktop');
      const previous = bridge.localBrains;
      onTestFinished(() => {
        Object.assign(bridge, { localBrains: previous });
      });
      Reflect.deleteProperty(bridge, 'localBrains');
    }
    const root = createRootRoute();
    const local = createRoute({
      getParentRoute: () => root,
      path: '/this-device/$brainId',
      component: () => (
        <Command label="Search" query="" onQueryChange={() => {}} resetHighlightKey="">
          <CommandList>
            <PaletteSettings
              query="e"
              brainPages={state !== 'another search scope'}
              onCount={() => {}}
              onChosen={() => {}}
            />
          </CommandList>
        </Command>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([local]),
      history: createMemoryHistory({ initialEntries: [`/this-device/${BRAIN_ID}`] }),
    });
    const rendered = renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await rendered.findByRole('option', { name: /Check spelling while typing.*Spelling/ });
    const options = rendered.getAllByRole('option').map((option) => option.textContent);
    expect(options.some((text) => text?.includes('Brain › General'))).toBe(
      state === 'ready' || state === 'no bridge',
    );
    expect(options.some((text) => text?.includes('Delete brain'))).toBe(state === 'ready');
  },
);
