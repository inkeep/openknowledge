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
  test('returning to the window picks up an updater that finished booting', async () => {
    const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    show();
    await screen.findByText('Automatic updates are not available right now');

    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
  });

  test('the window becoming visible again rereads the updater state', async () => {
    const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    show();
    await screen.findByText('Automatic updates are not available right now');

    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() =>
      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull(),
    );
  });

  test('a check started elsewhere refreshes a stale unavailable state', async () => {
    const { query, emit } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
    show();
    await screen.findByText('Automatic updates are not available right now');

    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => emit({ phase: 'settled' }));

    await waitFor(() =>
      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull(),
    );
  });

  test('a page left open in a focused window picks up an updater that finishes booting', async () => {
    vi.useFakeTimers();
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('Automatic updates are not available right now')).not.toBeNull();

      query.mockResolvedValue({
        schemaIncompatibility: null,
        about: CLOUD_ABOUT,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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

  test('a failed reread does not stop the wait for the updater', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge({ ...CLOUD_ABOUT, updateChecks: 'unavailable' });
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('Automatic updates are not available right now')).not.toBeNull();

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

  test('a failed first read still reaches an updater that finishes booting', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge(CLOUD_ABOUT);
      query.mockRejectedValueOnce(new Error('state query gone'));
      show();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      expect(
        screen.getByRole('button', { name: 'Check for updates' }).hasAttribute('disabled'),
      ).toBe(false);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  test('a state query that keeps failing stops rereading after a bounded wait', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { query } = installBridge(CLOUD_ABOUT);
      query.mockRejectedValue(new Error('state query gone'));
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

test('self-managed About shows rebuild guidance on the first commit', () => {
  installBridge(null, '1.0.0', SELF_MANAGED);
  show();
  expect(screen.getByText('Rebuild from newer source and reopen the app')).toBeVisible();
  expect(screen.queryByText('Automatic updates are not available right now')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
});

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
});

const PAUSED_ABOUT: OkAboutInfo = { ...CLOUD_ABOUT, syncPausedForUpdate: ['Product Roadmap'] };

const WHY_PAUSED = 'Update OpenKnowledge to resume syncing. Your changes are still on this Mac.';

const pausedNotice = (name: string | RegExp = 'Sync paused for Product Roadmap') =>
  screen.findByRole('group', { name });

describe('About while Cloud refuses to sync this version', () => {
  test.each([
    [['Roadmap'], 'Sync paused for Roadmap'],
    [['Notes', 'Roadmap'], 'Sync paused for Notes and Roadmap'],
    [['Design', 'Notes', 'Plans', 'Roadmap'], 'Sync paused for Design, Notes, Plans, and Roadmap'],
  ])('names the paused brains %j', async (brains, title) => {
    installBridge({ ...CLOUD_ABOUT, syncPausedForUpdate: brains });
    show();
    expect(await pausedNotice(title)).toBeVisible();
  });

  test.each([
    ['darwin', WHY_PAUSED],
    ['win32', 'Update OpenKnowledge to resume syncing. Your changes are still on this computer.'],
  ] as const)('says on %s where the waiting changes are', async (platform, why) => {
    installBridge(PAUSED_ABOUT, undefined, { platform });
    show();
    expect(within(await pausedNotice()).getByText(why)).toBeVisible();
  });

  test('says nothing when every brain syncs, and Check for updates answers in its row', async () => {
    const { checkNow, emit } = installBridge(CLOUD_ABOUT);
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
    expect(checkNow.mock.calls).toEqual([[{ from: 'settings', report: 'page' }]]);
    act(() => emit({ phase: 'started' }));
    act(() => emit({ phase: 'settled', outcome: { kind: 'none-newer' } }));
    expect(screen.getByRole('status')).toHaveTextContent('No newer version was found.');
    expect(screen.queryByText(/Sync paused/)).toBeNull();
  });

  test('appears and goes as Cloud refuses and accepts the app again', async () => {
    const { query, emitAboutChanged } = installBridge(CLOUD_ABOUT);
    show();
    await screen.findByRole('button', { name: 'Check for updates' });
    query.mockResolvedValue({ schemaIncompatibility: null, about: PAUSED_ABOUT });
    act(() => emitAboutChanged());
    expect(await pausedNotice()).toBeVisible();
    query.mockResolvedValue({ schemaIncompatibility: null, about: CLOUD_ABOUT });
    act(() => emitAboutChanged());
    await waitFor(() => expect(screen.queryByText(/Sync paused/)).toBeNull());
  });

  test('Update and Check for updates both bring the result to the page', async () => {
    const { checkNow } = installBridge(PAUSED_ABOUT);
    show();
    const notice = await pausedNotice();
    await userEvent.click(within(notice).getByRole('button', { name: 'Update' }));
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(checkNow.mock.calls).toEqual([
      [{ from: 'settings', report: 'page' }],
      [{ from: 'settings', report: 'page' }],
    ]);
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
      outcome: { kind: 'manual-download', version: '1.4.0' },
      says: 'Version 1.4.0 is available to download.',
      offers: ['Download'],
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
      outcome: { kind: 'none-newer' },
      says: 'No newer version was found.',
      offers: ['Check again', 'Download'],
    },
    {
      outcome: { kind: 'failed', reason: 'offline' },
      says: "Couldn't check for updates because this device is offline.",
      offers: ['Check again', 'Download'],
    },
    {
      outcome: { kind: 'failed', reason: 'timed-out' },
      says: "Couldn't check for updates because the update server took too long to respond.",
      offers: ['Check again', 'Download'],
    },
    {
      outcome: { kind: 'failed', reason: 'restart-needed' },
      says: "OpenKnowledge can't check again until it restarts. Quit and reopen it, then check again.",
      offers: ['Download'],
    },
    {
      outcome: { kind: 'failed', reason: 'download-failed' },
      says: "The update couldn't be downloaded.",
      offers: ['Check again', 'Download'],
    },
    {
      outcome: { kind: 'failed', reason: 'other' },
      says: "Couldn't check for updates.",
      offers: ['Check again', 'Download'],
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

  test('starts no check when it was opened for anything else', async () => {
    const { checkNow } = installBridge(PAUSED_ABOUT);
    show();
    await pausedNotice();
    expect(checkNow).not.toHaveBeenCalled();
  });
});
