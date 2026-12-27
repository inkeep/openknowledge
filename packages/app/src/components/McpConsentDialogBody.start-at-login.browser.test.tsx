import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  OkMcpWiringConfirmRequest,
  OkMcpWiringResult,
  OkMcpWiringShowPayload,
  OkShowIconAndStartAtLoginNotApplied,
} from '@/lib/desktop-bridge-types';
import { createMcpConsentStore, type McpConsentStore } from '@/lib/mcp-consent-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
import { BaseToaster } from './ui/base-toast';

const LABEL = 'Add menu bar icon and start at login';

const PAYLOAD: OkMcpWiringShowPayload = {
  origin: 'first-run',
  showIconAndStartAtLoginOffered: true,
  pathInstall: {
    commandName: 'openknowledge-cloud',
    shellDetected: false,
    rcFilesToTouch: [],
    alreadyInstalled: false,
  },
  globalSkills: [],
};

function install({
  offered = true,
  startAtLoginNeedsNewerMacOS = false,
  runsFromTemporaryPlace = false,
  shellDetected = false,
  iconPlace = 'menu-bar',
  iconPlaceRead = async () => iconPlace,
  confirmResult = async () => ({ ok: true }),
  skipResult = async () => ({ ok: true }),
  notApplied = async () => null,
}: {
  offered?: boolean;
  startAtLoginNeedsNewerMacOS?: boolean;
  runsFromTemporaryPlace?: boolean;
  shellDetected?: boolean;
  iconPlace?: BackgroundHostIconPlace;
  iconPlaceRead?: () => Promise<BackgroundHostIconPlace>;
  confirmResult?: () => Promise<OkMcpWiringResult>;
  skipResult?: () => Promise<OkMcpWiringResult>;
  notApplied?: () => Promise<OkShowIconAndStartAtLoginNotApplied | null>;
} = {}) {
  const calls: string[] = [];
  let outcomeReads = 0;
  const confirmRequests: OkMcpWiringConfirmRequest[] = [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      runsFromTemporaryPlace,
      config: { mcpLauncher: 'cloud' },
      cloud: {
        backgroundHost: { iconPlace: iconPlaceRead, startAtLoginNeedsNewerMacOS },
      },
      mcpWiring: {
        detectedEditors: async () => ({ editors: [], globalSkills: [] }),
        confirm: (request: OkMcpWiringConfirmRequest) => {
          calls.push('confirm');
          confirmRequests.push(request);
          return confirmResult();
        },
        showIconAndStartAtLoginNotApplied: () => {
          outcomeReads += 1;
          return notApplied();
        },
        onShow: (listener: (payload: OkMcpWiringShowPayload) => void) => {
          listener({
            ...PAYLOAD,
            showIconAndStartAtLoginOffered: offered,
            pathInstall: { ...PAYLOAD.pathInstall, shellDetected },
          });
          return () => {};
        },
        signalReady: () => {},
        skip: () => {
          calls.push('skip');
          return skipResult();
        },
      },
    },
  });
  const store = createMcpConsentStore();
  store.install({ bridge: window.okDesktop });
  return { calls, confirmRequests, outcomeReads: () => outcomeReads, store };
}

function renderBody(store: McpConsentStore, payload?: OkMcpWiringShowPayload) {
  renderWithI18n(<McpConsentDialogBody store={store} payload={payload} />);
}

afterEach(() => {
  toast.clearAll();
  cleanup();
  delete window.okDesktop;
});

test.each([
  [
    'menu-bar',
    'Add menu bar icon and start at login',
    'Keeps folders syncing after you close the app, and starts OpenKnowledge in the menu bar when you log in.',
  ],
  [
    'tray',
    'Add system tray icon and start at login',
    'Keeps folders syncing after you close the app, and starts OpenKnowledge in the system tray when you log in.',
  ],
  [
    'none',
    'Keep running in the background and start at login',
    'Keeps folders syncing after you close the app, and opens OpenKnowledge when you log in.',
  ],
] as const)(
  'where the icon lives in the %s place, the ticked checkbox reads "%s" and its Learn more says what it does',
  async (iconPlace, label, summary) => {
    const { store } = install({ iconPlace });
    renderBody(store);
    const checkbox = await screen.findByRole('checkbox', { name: label });
    expect(checkbox).toBeChecked();

    const learnMore = page.getByRole('button', {
      name: 'Learn more about the background process',
      exact: true,
    });
    await expect.element(learnMore).toHaveTextContent('Learn more');
    await learnMore.click();
    const popover = page.getByRole('dialog', {
      name: 'Learn more about the background process',
      exact: true,
    });
    await expect.element(popover).toBeVisible();
    await expect.element(popover).toMatchTextContent(summary);
    expect(checkbox).toBeChecked();
  },
);

test('on a macOS version that cannot start the app at login, setup offers only the icon and reports only the icon', async () => {
  const { store, confirmRequests } = install({
    startAtLoginNeedsNewerMacOS: true,
    notApplied: async () => 'icon',
  });
  renderWithI18n(
    <>
      <McpConsentDialogBody store={store} />
      <BaseToaster />
    </>,
  );
  expect(await screen.findByRole('checkbox', { name: 'Add menu bar icon' })).toBeChecked();
  await page.getByRole('button', { name: 'Learn more about the background process' }).click();
  await expect
    .element(page.getByRole('dialog', { name: 'Learn more about the background process' }))
    .toMatchTextContent('Keeps folders syncing after you close the app.');
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByText(/log ?in/i)).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
  await waitFor(() => expect(store.getSnapshot()).toBeNull());
  expect(confirmRequests).toEqual([expect.objectContaining({ showIconAndStartAtLogin: true })]);
  const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
  expect(
    await notices.findByText(
      "Couldn't turn on the icon. Turn it on in Settings > Startup and background.",
    ),
  ).toBeVisible();
});

test.each([
  [true, true, 'The terminal command and Start at login'],
  [true, false, 'The terminal command'],
  [false, true, 'Start at login'],
  [false, false, null],
])(
  'finishing setup from the disk image with the command ticked=%s and the icon ticked=%s says what waits: %s',
  async (command, icon, waits) => {
    const { store } = install({ runsFromTemporaryPlace: true, shellDetected: true });
    renderWithI18n(
      <>
        <McpConsentDialogBody store={store} />
        <BaseToaster />
      </>,
    );
    const iconBox = await screen.findByRole('checkbox', { name: LABEL });
    if (!command) await userEvent.click(screen.getByRole('checkbox', { name: /CLI command/ }));
    if (!icon) await userEvent.click(iconBox);
    const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
    const lastWord = waits === null ? /This can be configured in Settings/ : /will work once you/;
    const [said] = await Promise.all([
      vi.waitFor(() => notices.getByText(lastWord), { timeout: 10_000 }),
      userEvent.click(screen.getByRole('button', { name: 'Finish setup' })),
    ]);
    if (waits === null) expect(notices.queryByText(/will work once you/)).toBeNull();
    else
      expect(said).toHaveTextContent(
        `${waits} will work once you quit OpenKnowledge and open it from your Applications folder.`,
      );
  },
);

test('a Start at login that could not be turned on from the disk image is not promised for later', async () => {
  const { store } = install({
    runsFromTemporaryPlace: true,
    notApplied: async () => 'icon',
  });
  renderWithI18n(
    <>
      <McpConsentDialogBody store={store} />
      <BaseToaster />
    </>,
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Finish setup' }));
  const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
  expect(await notices.findByText(/Couldn't turn on the icon or Start at login/)).toBeVisible();
  expect(notices.queryByText(/will work once you/)).toBeNull();
});

test.each(['Skip for now', 'Escape'] as const)(
  '%s ends first-launch setup without turning anything on',
  async (action) => {
    const { calls, store } = install();
    renderBody(store);
    const setup = await screen.findByRole('alertdialog');
    expect(await within(setup).findByRole('checkbox', { name: LABEL })).toBeChecked();
    if (action === 'Escape') await userEvent.keyboard('{Escape}');
    else await userEvent.click(within(setup).getByRole('button', { name: action }));
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(calls).toEqual(['skip']);
  },
);

test.each([true, false])(
  'Finish with the box ticked=%s asks to turn on the icon and Start at login only when ticked',
  async (ticked) => {
    const { calls, confirmRequests, outcomeReads, store } = install();
    renderBody(store);
    const checkbox = await screen.findByRole('checkbox', { name: LABEL });
    if (!ticked) await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(confirmRequests).toHaveLength(1);
    expect(confirmRequests[0]?.showIconAndStartAtLogin).toBe(ticked ? true : undefined);
    expect(calls).toEqual(['confirm']);
    expect(outcomeReads()).toBe(ticked ? 1 : 0);
  },
);

test('Finish pressed while the icon place is still being read waits and then asks for the ticked box', async () => {
  const iconPlaceAnswer = Promise.withResolvers<BackgroundHostIconPlace>();
  const { confirmRequests, store } = install({ iconPlaceRead: () => iconPlaceAnswer.promise });
  renderBody(store);
  const finish = await screen.findByRole('button', { name: 'Finish setup' });
  finish.focus();
  await userEvent.keyboard('{Enter}');
  await act(async () => iconPlaceAnswer.resolve('menu-bar'));
  expect(await screen.findByRole('checkbox', { name: LABEL })).toBeChecked();
  await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
  await waitFor(() => expect(store.getSnapshot()).toBeNull());
  expect(confirmRequests).toEqual([expect.objectContaining({ showIconAndStartAtLogin: true })]);
});

test.each([
  [
    'menu-bar',
    'icon',
    LABEL,
    "Couldn't turn on the icon or Start at login. Turn them on in Settings > Startup and background.",
  ],
  [
    'menu-bar',
    'start-at-login',
    LABEL,
    "Couldn't turn on Start at login. Turn it on in Settings > Startup and background.",
  ],
  [
    'none',
    'icon',
    'Keep running in the background and start at login',
    "Couldn't keep running in the background or turn on Start at login. Turn them on in Settings > Startup and background.",
  ],
  [
    'menu-bar',
    'start-at-login-held',
    LABEL,
    'Start at login needs approval. Allow it in Settings > Startup and background.',
  ],
] as const)(
  'where the icon lives in the %s place, Finish closes setup and reports the %s outcome once, however long after setup it is known',
  async (iconPlace, part, label, message) => {
    const known = Promise.withResolvers<OkShowIconAndStartAtLoginNotApplied>();
    const { store } = install({ iconPlace, notApplied: () => known.promise });
    const noticesPublished = vi.spyOn(toast, 'show');
    onTestFinished(() => noticesPublished.mockRestore());
    renderWithI18n(
      <>
        <McpConsentDialogBody store={store} />
        <BaseToaster />
      </>,
    );
    expect(await screen.findByRole('checkbox', { name: label })).toBeChecked();
    const finish = screen.getByRole('button', { name: 'Finish setup' });
    finish.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(
      noticesPublished.mock.calls.filter(([{ tone }]) => tone === 'error' || tone === 'warning'),
    ).toEqual([]);
    known.resolve(part);
    const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
    expect(await notices.findByText(message)).toBeVisible();
    expect(notices.getAllByText(message)).toHaveLength(1);
    expect(
      noticesPublished.mock.calls
        .map(([notice]) => notice)
        .filter(({ tone }) => tone === 'error' || tone === 'warning'),
    ).toEqual([
      {
        title: message,
        tone: part === 'start-at-login-held' ? 'warning' : 'error',
        lifetime: { kind: 'until-closed' },
      },
    ]);
  },
);

test.each(['Finish setup', 'Skip for now'])(
  'where setup does not offer it, there is no checkbox and %s asks for nothing',
  async (action) => {
    const { store, calls, confirmRequests } = install({ offered: false });
    renderBody(store);
    await userEvent.click(await screen.findByRole('button', { name: action }));
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(screen.queryByRole('checkbox', { name: LABEL })).toBeNull();
    expect(confirmRequests.every((request) => request.showIconAndStartAtLogin === undefined)).toBe(
      true,
    );
    expect(calls).toEqual([action === 'Finish setup' ? 'confirm' : 'skip']);
  },
);

test('a pending Skip shows Working on Skip and leaves the Finish label intact', async () => {
  const pending = Promise.withResolvers<OkMcpWiringResult>();
  const refusal = { ok: false, error: 'Could not save the setup choice' } as const;
  onTestFinished(() => pending.resolve(refusal));
  const { store } = install({ skipResult: () => pending.promise });
  renderBody(store);
  await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
  expect(screen.getByRole('button', { name: 'Finish setup' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(screen.getByRole('button', { name: 'Working' })).toHaveAttribute('aria-disabled', 'true');
  await act(async () => pending.resolve(refusal));
  expect(screen.getByRole('button', { name: 'Skip for now' })).toBeEnabled();
});

test.each(['Finish setup', 'Skip for now'])(
  'a held %s keeps keyboard focus and Enter retries without another request while busy',
  async (action) => {
    const pending = Promise.withResolvers<OkMcpWiringResult>();
    const refusal = { ok: false, error: 'Could not save the setup choice' } as const;
    onTestFinished(() => pending.resolve(refusal));
    let firstRequest = true;
    const result = async (): Promise<OkMcpWiringResult> => {
      if (!firstRequest) return { ok: true };
      firstRequest = false;
      return pending.promise;
    };
    const finishing = action === 'Finish setup';
    const { store, calls } = install(
      finishing ? { confirmResult: result } : { skipResult: result },
    );
    renderBody(store);
    const button = await screen.findByRole('button', { name: action });
    button.focus();
    const request = finishing ? 'confirm' : 'skip';
    await userEvent.keyboard('{Enter}');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    expect(calls).toEqual([request]);
    expect(store.getSnapshot()).not.toBeNull();
    await act(async () => pending.resolve(refusal));
    expect(button).toHaveAttribute('aria-disabled', 'false');
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(calls).toEqual([request, request]);
  },
);
