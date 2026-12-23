import { act, cleanup, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkUpdateCheckOutcome } from '@/lib/desktop-bridge-types';
import { checkForUpdates } from '@/lib/update-check';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UpdateNoticeToasts } from './UpdateNoticeToasts';

afterEach(() => {
  cleanup();
  resetUpdateNoticesForTests();
});

function startApp(checkNow: () => void = () => {}) {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { checkNow },
    otherMembers: { platform: 'darwin', cliCommandName: 'openknowledge' },
  });
  installUpdateNoticesBridge();
  renderWithI18n(
    <>
      <BaseToaster />
      <UpdateNoticeToasts />
    </>,
  );
  return bridge;
}

async function ask() {
  const bridge = window.okDesktop;
  if (bridge === undefined) throw new Error('The stand-in installed no bridge.');
  await checkForUpdates(bridge, { from: 'command-palette' });
}

const settle = (
  bridge: ReturnType<typeof startApp>,
  outcome: OkUpdateCheckOutcome,
  runningDownload?: string,
) => act(() => bridge.updateEvents.manualCheck({ phase: 'settled', outcome, runningDownload }));

async function onlyToast(text: string): Promise<HTMLElement> {
  return vi.waitFor(() => {
    const cards = shownNoticeCards();
    expect(cards.map((card) => card.textContent)).toEqual([expect.stringContaining(text)]);
    return cards[0] as HTMLElement;
  });
}

const controls = (card: HTMLElement) =>
  [...within(card).queryAllByRole('button'), ...within(card).queryAllByRole('link')]
    .map((control) => control.textContent)
    .filter((name) => name !== '');

test('one toast at a time carries a check from asking through the download to Relaunch', async () => {
  const bridge = startApp();
  await ask();
  expect(bridge.requests.checkNowReports).toEqual(['page']);
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  await onlyToast('Checking for updates…');

  settle(bridge, { kind: 'downloading', version: '9.9.9' });
  const downloading = await onlyToast('Downloading version 9.9.9');
  expect(
    within(downloading)
      .getByRole('progressbar', { name: 'Download progress' })
      .hasAttribute('aria-valuenow'),
  ).toBe(false);
  expect(downloading.textContent).not.toContain('0%');
  act(() => bridge.updateEvents.downloadProgress({ version: '9.9.9', percent: 64 }));
  await vi.waitFor(() =>
    expect(
      within(downloading)
        .getByRole('progressbar', { name: 'Download progress' })
        .getAttribute('aria-valuenow'),
    ).toBe('64'),
  );

  settle(bridge, { kind: 'ready', version: '9.9.9' });
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  const ready = await onlyToast('Version 9.9.9 is ready');
  expect(within(ready).getByRole('button', { name: 'Relaunch' })).toBeTruthy();
});

test.each<{ outcome: OkUpdateCheckOutcome; says: string; offers: string[] }>([
  { outcome: { kind: 'none-newer' }, says: 'No newer version was found.', offers: [] },
  {
    outcome: { kind: 'manual-download', version: '9.9.9' },
    says: 'Version 9.9.9 is available to download.',
    offers: ['Download'],
  },
  {
    outcome: { kind: 'failed', reason: 'offline' },
    says: "Couldn't check for updates because this device is offline.",
    offers: ['Check again', 'Download'],
  },
  {
    outcome: { kind: 'failed', reason: 'restart-needed' },
    says: "OpenKnowledge can't check again until it restarts.",
    offers: ['Download'],
  },
])('a check that ends in $outcome says so in the toast', async ({ outcome, says, offers }) => {
  const bridge = startApp();
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  await onlyToast('Checking for updates…');
  settle(bridge, outcome);
  expect(controls(await onlyToast(says)).sort()).toEqual(offers.sort());
});

test('a download that fails after its toast was closed still says so, and Check again asks again', async () => {
  const bridge = startApp();
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'downloading', version: '9.9.9' });
  const downloading = await onlyToast('Downloading version 9.9.9');
  await userEvent.click(within(downloading).getByRole('button', { name: 'Close toast' }));
  await vi.waitFor(() => expect(shownNoticeCards()).toEqual([]));

  settle(bridge, { kind: 'failed', reason: 'download-failed' });
  const failed = await onlyToast("The update couldn't be downloaded.");
  await userEvent.click(within(failed).getByRole('button', { name: 'Check again' }));
  expect(bridge.requests.checkNowReports).toEqual(['page', 'page']);
});

test('a check another window or the app menu asked for shows no answer here, also after one of its own', async () => {
  const bridge = startApp();
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'manual-download', version: '9.9.8' });
  const own = await onlyToast('Version 9.9.8 is available to download.');
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'none-newer' });
  await act(async () => {});
  await onlyToast('Version 9.9.8 is available to download.');
  await userEvent.click(within(own).getByRole('button', { name: 'Close toast' }));
  await vi.waitFor(() => expect(shownNoticeCards()).toEqual([]));

  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  await onlyToast('Checking for updates…');
  settle(bridge, { kind: 'none-newer' });
  await vi.waitFor(() => expect(shownNoticeCards()).toEqual([]));
});

test('a download this window started reports its failure once, whatever other checks do meanwhile', async () => {
  const bridge = startApp();
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'downloading', version: '9.9.9' });
  await onlyToast('Downloading version 9.9.9');

  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'failed', reason: 'offline' }, '9.9.9');
  await act(async () => {});
  await onlyToast('Downloading version 9.9.9');

  settle(bridge, { kind: 'failed', reason: 'download-failed' });
  const failed = await onlyToast("The update couldn't be downloaded.");
  await userEvent.click(within(failed).getByRole('button', { name: 'Close toast' }));
  await vi.waitFor(() => expect(shownNoticeCards()).toEqual([]));
  settle(bridge, { kind: 'failed', reason: 'download-failed' });
  await act(async () => {});
  expect(shownNoticeCards()).toEqual([]);
});

test.each<{ ends: string; outcome: OkUpdateCheckOutcome; says: string }>([
  {
    ends: 'in a build that cannot be installed',
    outcome: { kind: 'manual-download', version: '9.9.9' },
    says: 'Version 9.9.9 is available to download.',
  },
  {
    ends: "unreported, under another window's check",
    outcome: { kind: 'failed', reason: 'offline' },
    says: "The update couldn't be downloaded.",
  },
])('a download that ends $ends stops saying it is downloading', async ({ outcome, says }) => {
  const bridge = startApp();
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'downloading', version: '9.9.9' }, '9.9.9');
  await onlyToast('Downloading version 9.9.9');
  settle(bridge, outcome);
  await onlyToast(says);
});

test("a download that finishes while another window's check runs gives way to Relaunch", async () => {
  const bridge = startApp();
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'downloading', version: '9.9.9' }, '9.9.9');
  await onlyToast('Downloading version 9.9.9');
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  settle(bridge, { kind: 'failed', reason: 'offline' });
  await onlyToast('Version 9.9.9 is ready');
});

test('Check again keeps the failure on screen when the request never reaches the updater', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  let reachable = true;
  const bridge = startApp(() => {
    if (!reachable) throw new Error('IPC channel closed');
  });
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'failed', reason: 'offline' });
  const failed = await onlyToast('because this device is offline.');
  reachable = false;
  await userEvent.click(within(failed).getByRole('button', { name: 'Check again' }));
  await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  await onlyToast('because this device is offline.');
});
