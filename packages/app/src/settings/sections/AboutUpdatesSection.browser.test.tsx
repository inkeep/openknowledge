import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import type {
  OkAboutInfo,
  OkDesktopBridge,
  OkUpdateCheckNowOptions,
  OkUpdateCheckOutcome,
  OkUpdateManualCheckInfo,
} from '@/lib/desktop-bridge-types';
import { watchUpdateActivity } from '@/lib/update-activity';
import { requestUpdateCheck, takeUpdateCheckRequest } from '@/lib/update-check-request';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AboutUpdatesSection } from './AboutUpdatesSection';

const CLOUD_ABOUT: OkAboutInfo = {
  productName: 'OpenKnowledge Cloud',
  version: '0.81.5-cloud.1343',
  releaseNotesUrl: 'https://example.test/releases/tag/v0.81.5-cloud.1343',
  updateChecks: 'available',
  syncPausedForUpdate: [],
};

function installBridge(
  about: OkAboutInfo | null,
  appVersion = about?.version ?? '0.0.0',
  members: Partial<Pick<OkDesktopBridge, 'cliCommandName' | 'config' | 'platform'>> = {},
) {
  const openExternal = vi.fn(async (_url: string) => {});
  const checkNow = vi.fn(async (_options?: OkUpdateCheckNowOptions) => {});
  const query = vi.fn(async () => ({
    schemaIncompatibility: null,
    ...(about ? { about } : {}),
  }));
  const manualCheckListeners = new Set<(info: OkUpdateManualCheckInfo) => void>();
  let emitAboutChanged: () => void = () => {};
  Object.defineProperty(window, 'okDesktop', {
    value: {
      platform: 'darwin',
      cliCommandName: 'openknowledge-cloud',
      ...members,
      appVersion,
      shell: { openExternal },
      update: { checkNow },
      state: { query },
      onUpdateManualCheck: (cb: (info: OkUpdateManualCheckInfo) => void) => {
        manualCheckListeners.add(cb);
        return () => {
          manualCheckListeners.delete(cb);
        };
      },
      onAboutChanged: (cb: () => void) => {
        emitAboutChanged = cb;
        return () => {};
      },
      onUpdateDownloaded: () => () => {},
      onUpdateDownloadProgress: () => () => {},
      onUpdateFetchingLatest: () => () => {},
      onUpdateRelaunching: () => () => {},
      onUpdateRelaunchFailed: () => () => {},
    },
    configurable: true,
    writable: true,
  });
  const installed = window.okDesktop;
  if (!installed) throw new Error('Expected the installed test bridge');
  onTestFinished(watchUpdateActivity(installed));
  return {
    openExternal,
    checkNow,
    query,
    emit: (info: OkUpdateManualCheckInfo) => {
      for (const listener of manualCheckListeners) listener(info);
    },
    emitAboutChanged: () => emitAboutChanged(),
  };
}

afterEach(() => {
  cleanup();
  takeUpdateCheckRequest();
  Reflect.deleteProperty(window, 'okDesktop');
});

function show() {
  const bridge = window.okDesktop;
  if (!bridge) throw new Error('Expected the installed test bridge');
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <AboutUpdatesSection bridge={bridge} open={() => {}} />
    </QueryClientProvider>,
  );
}

describe('About page updater availability', () => {
  test('before the first check and while offline, Settings never suggests restarting or claims success', async () => {
    const { checkNow, query, emitAboutChanged } = installBridge(CLOUD_ABOUT);
    show();
    expect(await screen.findByText('Not checked yet')).toBeVisible();
    query.mockResolvedValue({
      schemaIncompatibility: null,
      about: {
        ...CLOUD_ABOUT,
        updateStatus: {
          lastSuccessfulCheckAt: new Date(Date.now() - 8.5 * 60_000).toISOString(),
          outcome: { kind: 'failed', reason: 'offline' },
        },
      },
    });
    act(() => emitAboutChanged());
    expect(await screen.findByText(/this device is offline/)).toBeVisible();
    expect(await screen.findByText('Last checked 8 minutes ago')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
    expect(checkNow).not.toHaveBeenCalled();
  });

  test('a success ages out on the open page after two hours, without a check', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { checkNow } = installBridge({
      ...CLOUD_ABOUT,
      updateStatus: {
        lastSuccessfulCheckAt: new Date(Date.now() - 119 * 60_000).toISOString(),
        outcome: { kind: 'none-newer' },
      },
    });
    show();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByText('You’re up to date')).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(screen.getByText(/Last checked /)).toBeVisible();
    expect(screen.queryByText('You’re up to date')).toBeNull();
    expect(checkNow).not.toHaveBeenCalled();
  });

  test('rereading the same old error cannot overwrite a newer manual recovery instruction', async () => {
    const { emit } = installBridge({
      ...CLOUD_ABOUT,
      updateStatus: { lastSuccessfulCheckAt: null, outcome: { kind: 'failed', reason: 'offline' } },
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    await act(async () => {
      emit({ phase: 'started' });
      emit({ phase: 'settled', outcome: { kind: 'failed', reason: 'restart-needed' } });
    });
    expect(screen.getByRole('status')).toHaveTextContent(
      "OpenKnowledge can't check again until it restarts. Quit and reopen it, then check again.",
    );
  });

  test('a background download hands focus from the download link to Check', async () => {
    const { query, emitAboutChanged } = installBridge({
      ...CLOUD_ABOUT,
      updateStatus: {
        lastSuccessfulCheckAt: null,
        outcome: { kind: 'manual-download', version: '1.4.0' },
      },
    });
    show();
    const link = await screen.findByRole('link', { name: 'Download' });
    link.focus();
    query.mockResolvedValue({
      schemaIncompatibility: null,
      about: {
        ...CLOUD_ABOUT,
        updateStatus: {
          lastSuccessfulCheckAt: null,
          outcome: { kind: 'downloading', version: '1.4.0' },
        },
      },
    });
    act(() => emitAboutChanged());
    expect(await screen.findByText('Downloading version 1.4.0')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toHaveFocus();
  });

  test('coming back to the window, and a check started elsewhere, read again whether updates can be checked', async () => {
    const { query, emit } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    const unavailable = 'Automatic updates are not available right now';
    const answerNow = (updateChecks: OkAboutInfo['updateChecks']) =>
      query.mockResolvedValue({
        schemaIncompatibility: null,
        about: { ...CLOUD_ABOUT, updateChecks },
      });
    show();
    await screen.findByText(unavailable);

    answerNow('available');
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled(),
    );
    expect(screen.queryByText(unavailable)).toBeNull();

    answerNow('unavailable');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await screen.findByText(unavailable);

    answerNow('available');
    act(() => emit({ phase: 'settled' }));
    await waitFor(() => expect(screen.queryByText(unavailable)).toBeNull());
  });

  test('a build whose updater never starts stops rereading after a bounded wait', async () => {
    vi.useFakeTimers();
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      const readsAfterWait = query.mock.calls.length;
      expect(readsAfterWait).toBeGreaterThan(1);
      expect(readsAfterWait).toBeLessThanOrEqual(25);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(600_000);
      });
      expect(query.mock.calls.length).toBe(readsAfterWait);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a page left open reads again until the updater has started, also after a read that failed', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      query.mockRejectedValueOnce(new Error('state query not ready'));
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByText('Automatic updates are not available right now')).toBeVisible();

      query.mockRejectedValueOnce(new Error('state query gone'));
      query.mockResolvedValue({
        schemaIncompatibility: null,
        about: CLOUD_ABOUT,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      expect(warn).toHaveBeenCalledWith(
        '[about-updates] bridge.state.query() failed',
        expect.any(Error),
      );
      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test('an available updater is not polled', async () => {
    vi.useFakeTimers();
    try {
      const { query } = installBridge(CLOUD_ABOUT);
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

const SELF_MANAGED = { config: { updateEligibility: 'self-managed' } as OkDesktopBridge['config'] };

test('self-managed About says why sync is paused, and offers no update of its own', async () => {
  installBridge(
    { ...PAUSED_ABOUT, version: '1.0.0', updateChecks: 'not-applicable' },
    '1.0.0',
    SELF_MANAGED,
  );
  show();
  const notice = await pausedNotice();
  expect(within(notice).getByText(WHY_PAUSED)).toBeVisible();
  expect(within(notice).queryAllByRole('button')).toEqual([]);
  expect(within(notice).queryAllByRole('link')).toEqual([]);
  expect(screen.getByText('Rebuild from newer source and reopen the app')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
});

const PAUSED_ABOUT: OkAboutInfo = { ...CLOUD_ABOUT, syncPausedForUpdate: ['Product Roadmap'] };

const WHY_PAUSED = 'Update OpenKnowledge to resume syncing. Your changes are still on this Mac.';

const pausedNotice = (name: string | RegExp = 'Sync paused for Product Roadmap') =>
  screen.findByRole('group', { name });

describe('About while Cloud refuses to sync this version', () => {
  test('names every paused brain and, off a Mac, says the waiting changes are on this computer', async () => {
    installBridge(
      { ...CLOUD_ABOUT, syncPausedForUpdate: ['Design', 'Notes', 'Plans', 'Roadmap'] },
      undefined,
      { platform: 'win32' },
    );
    show();
    const notice = await pausedNotice('Sync paused for Design, Notes, Plans, and Roadmap');
    expect(
      within(notice).getByText(
        'Update OpenKnowledge to resume syncing. Your changes are still on this computer.',
      ),
    ).toBeVisible();
  });

  test.each([
    { label: 'null', hasPriorCheck: false },
    { label: 'prior check', hasPriorCheck: true },
  ])('a missing manifest cannot borrow a prior check time ($label)', async ({ hasPriorCheck }) => {
    const lastSuccessfulCheckAt = hasPriorCheck ? new Date().toISOString() : null;
    const { checkNow, emit } = installBridge({
      ...CLOUD_ABOUT,
      updateStatus: { lastSuccessfulCheckAt, outcome: null },
    });
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    expect(checkNow.mock.calls).toEqual([[{ from: 'settings', report: 'page' }]]);
    act(() => emit({ phase: 'started' }));
    act(() => emit({ phase: 'settled', outcome: { kind: 'none-newer' } }));
    expect(screen.getByRole('status')).toHaveTextContent('No newer version was found.');
    expect(screen.queryByText(/Sync paused/)).toBeNull();
  });

  test('offers the download while update checks are unavailable', async () => {
    installBridge({ ...PAUSED_ABOUT, updateChecks: 'unavailable' });
    show();
    const notice = await pausedNotice();
    expect(within(notice).getByRole('link', { name: 'Download' })).toHaveAttribute(
      'href',
      'https://openknowledge.com/download/cloud',
    );
    expect(within(notice).queryByRole('button')).toBeNull();
  });

  test('the paused notice shows a background download instead of asking for another check', async () => {
    const { checkNow, query, emitAboutChanged } = installBridge({
      ...PAUSED_ABOUT,
      updateStatus: {
        lastSuccessfulCheckAt: null,
        outcome: { kind: 'downloading', version: '1.4.0', percent: 56 },
      },
    });
    show();
    const notice = await pausedNotice();
    expect(within(notice).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '56');
    expect(within(notice).queryByRole('button')).toBeNull();
    query.mockResolvedValue({
      schemaIncompatibility: null,
      about: {
        ...PAUSED_ABOUT,
        updateStatus: {
          lastSuccessfulCheckAt: null,
          outcome: { kind: 'failed', reason: 'download-failed' },
        },
      },
    });
    act(() => emitAboutChanged());
    expect(await within(notice).findByText("The update couldn't be downloaded.")).toBeVisible();
    expect(within(notice).getByRole('link', { name: 'Download' })).toBeVisible();
    expect(checkNow).not.toHaveBeenCalled();
  });

  test.each([
    ['getting-latest', 'Getting the latest version…'],
    ['stopping-agents', 'Stopping agents…'],
    ['relaunching', 'Relaunching to update…'],
  ] as const)(
    'opening About during %s shows the active install without allowing a check',
    async (kind, text) => {
      const { checkNow } = installBridge({
        ...CLOUD_ABOUT,
        updateStatus: { lastSuccessfulCheckAt: null, outcome: { kind } },
      });
      show();
      expect(await screen.findByText(text, { exact: false })).toBeVisible();
      const button = screen.getByRole('button');
      expect(button).toHaveAttribute('aria-disabled', 'true');
      act(() => button.click());
      expect(checkNow).not.toHaveBeenCalled();
    },
  );

  const settledSteps: readonly {
    readonly outcome: OkUpdateCheckOutcome;
    readonly says: string;
    readonly offers: readonly string[];
  }[] = [
    {
      outcome: { kind: 'downloading', version: '1.4.0' },
      says: 'Downloading version 1.4.0',
      offers: [],
    },
    {
      outcome: { kind: 'manual-download', version: null },
      says: "This copy of OpenKnowledge can't update itself.",
      offers: ['Download'],
    },
    {
      outcome: { kind: 'ready', version: '1.4.0' },
      says: 'Version 1.4.0 is ready',
      offers: ['Check again'],
    },
    {
      outcome: { kind: 'failed', reason: 'offline' },
      says: "Couldn't check for updates because this device is offline.",
      offers: ['Check again', 'Download'],
    },
    {
      outcome: { kind: 'failed', reason: 'restart-needed' },
      says: "OpenKnowledge can't check again until it restarts. Quit and reopen it, then check again.",
      offers: ['Download'],
    },
  ];
  test.each(settledSteps)(
    'after a check that ended in $outcome, says what is next and keeps the focus',
    async ({ outcome, says, offers }) => {
      const { emit } = installBridge(PAUSED_ABOUT);
      show();
      const notice = await pausedNotice();
      const step = within(notice).getByRole('status');
      const update = within(notice).getByRole('button', { name: 'Update' });
      update.focus();

      act(() => emit({ phase: 'started' }));
      const checking = within(notice).getByRole('button', { name: 'Checking for updates' });
      expect(checking).toHaveAttribute('aria-disabled', 'true');
      expect(checking).toHaveAttribute('aria-busy', 'true');
      expect(checking).toHaveFocus();
      expect(step).toHaveTextContent('Checking for updates');

      act(() => emit({ phase: 'settled', outcome }));
      expect(step).toHaveTextContent(says);
      expect(step.isConnected).toBe(true);
      const controls = [
        ...within(notice).queryAllByRole('button'),
        ...within(notice).queryAllByRole('link'),
      ];
      expect(controls.map((control) => control.textContent)).toEqual(offers);
      expect(controls[0] ?? notice).toHaveFocus();
      expect(within(notice).getByText(WHY_PAUSED)).toBeVisible();
    },
  );

  test('Check again asks again, and the reason it failed goes while it runs', async () => {
    const { checkNow, emit } = installBridge(PAUSED_ABOUT);
    show();
    const notice = await pausedNotice();
    act(() => emit({ phase: 'settled', outcome: { kind: 'failed', reason: 'offline' } }));
    const reason = "Couldn't check for updates because this device is offline.";
    expect(within(notice).getByText(reason)).toBeVisible();
    await userEvent.click(within(notice).getByRole('button', { name: 'Check again' }));
    expect(checkNow.mock.calls).toEqual([[{ from: 'settings', report: 'page' }]]);
    act(() => emit({ phase: 'started' }));
    expect(within(notice).queryByText(reason)).toBeNull();
    await userEvent.click(within(notice).getByRole('button', { name: 'Checking for updates' }), {
      force: true,
    });
    expect(checkNow).toHaveBeenCalledTimes(1);
  });

  test('a person on the Download link moves to the button when a new check takes the link away', async () => {
    const { emit } = installBridge(PAUSED_ABOUT);
    show();
    const notice = await pausedNotice();
    act(() => emit({ phase: 'settled', outcome: { kind: 'none-newer' } }));
    expect(within(notice).getByRole('button', { name: 'Check again' })).toBeEnabled();
    within(notice).getByRole('link', { name: 'Download' }).focus();
    act(() => emit({ phase: 'started' }));
    expect(within(notice).getByRole('button', { name: 'Checking for updates' })).toHaveFocus();
  });

  test('a person elsewhere on the page keeps their place as the check moves on', async () => {
    const { emit } = installBridge(PAUSED_ABOUT);
    show();
    await pausedNotice();
    const elsewhere = screen.getByRole('link', { name: 'Release notes' });
    elsewhere.focus();
    act(() => emit({ phase: 'started' }));
    act(() => emit({ phase: 'settled', outcome: { kind: 'downloading', version: '1.4.0' } }));
    expect(elsewhere).toHaveFocus();
  });
});

describe('About opened to check for updates', () => {
  test('starts one check, once update checks are available', async () => {
    const { query, checkNow, emitAboutChanged } = installBridge({
      ...PAUSED_ABOUT,
      updateChecks: 'unavailable',
    });
    requestUpdateCheck();
    show();
    await pausedNotice();
    expect(checkNow).not.toHaveBeenCalled();

    query.mockResolvedValue({ schemaIncompatibility: null, about: PAUSED_ABOUT });
    act(() => emitAboutChanged());
    await waitFor(() =>
      expect(checkNow.mock.calls).toEqual([[{ from: 'settings-link', report: 'page' }]]),
    );

    query.mockResolvedValue({
      schemaIncompatibility: null,
      about: { ...PAUSED_ABOUT, syncPausedForUpdate: ['Field Notes'] },
    });
    act(() => emitAboutChanged());
    await pausedNotice('Sync paused for Field Notes');
    expect(checkNow).toHaveBeenCalledTimes(1);
  });

  test('starts another check when asked again while it is open', async () => {
    const { checkNow } = installBridge(PAUSED_ABOUT);
    requestUpdateCheck();
    show();
    await waitFor(() => expect(checkNow).toHaveBeenCalledTimes(1));
    act(() => requestUpdateCheck());
    await waitFor(() => expect(checkNow).toHaveBeenCalledTimes(2));
  });

  test('answers on the page before the paused brains are known, then in their notice once they are', async () => {
    const { query, checkNow, emit, emitAboutChanged } = installBridge(CLOUD_ABOUT);
    requestUpdateCheck();
    show();
    await waitFor(() =>
      expect(checkNow.mock.calls).toEqual([[{ from: 'settings-link', report: 'page' }]]),
    );

    const downloading = { kind: 'downloading', version: '1.4.0' } as const;
    const says = 'Downloading version 1.4.0';
    act(() => emit({ phase: 'started' }));
    act(() => emit({ phase: 'settled', outcome: downloading }));
    expect(await screen.findByText(says)).toBeVisible();

    query.mockResolvedValue({ schemaIncompatibility: null, about: PAUSED_ABOUT });
    act(() => emitAboutChanged());
    expect(within(await pausedNotice()).getByText(says)).toBeVisible();
    expect(screen.getAllByText(says)).toHaveLength(1);
  });

  test('offers the download when the check finds one and no brain is paused', async () => {
    const { checkNow, emit } = installBridge(CLOUD_ABOUT);
    requestUpdateCheck();
    show();
    await waitFor(() => expect(checkNow).toHaveBeenCalledTimes(1));
    const answer = screen.getByRole('status');
    expect(answer).toBeEmptyDOMElement();

    act(() => emit({ phase: 'started' }));
    act(() => emit({ phase: 'settled', outcome: { kind: 'manual-download', version: '1.4.0' } }));
    expect(answer).toHaveTextContent('Version 1.4.0 is available to download.');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'href',
      'https://openknowledge.com/download/cloud',
    );
  });

  test('keeps the answer to a check asked in the notice after the last brain resumes', async () => {
    const { query, emit, emitAboutChanged } = installBridge(PAUSED_ABOUT);
    show();
    const notice = await pausedNotice();
    await userEvent.click(within(notice).getByRole('button', { name: 'Update' }));
    act(() => emit({ phase: 'started' }));
    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => emitAboutChanged());
    await waitFor(() => expect(screen.queryByText(/Sync paused/)).toBeNull());

    act(() => emit({ phase: 'settled', outcome: { kind: 'failed', reason: 'download-failed' } }));
    expect(screen.getByRole('status')).toHaveTextContent("The update couldn't be downloaded.");
    expect(screen.getByRole('link', { name: 'Download' })).toBeVisible();
  });
});
