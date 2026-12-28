import type {
  OkUpdateRelaunchResult,
  OkUpdateWaitingChat,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainKey, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { t } from '@lingui/core/macro';
import { act, cleanup, screen, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { subscribeToOpenAgentChatRequests } from '@/comments/open-agent-chat';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { enterBrain, getShownBrain } from '@/lib/brain-scope';
import {
  type DesktopBridgeStandInAnswers,
  installDesktopBridgeStandIn,
} from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkUpdateCheckOutcome } from '@/lib/desktop-bridge-types';
import { hostPageUpdateOffer } from '@/lib/page-update-offer';
import { checkForUpdates } from '@/lib/update-check';
import {
  getNoticesSnapshot,
  installUpdateNoticesBridge,
  resetUpdateNoticesForTests,
} from '@/lib/update-notices-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { UpdateNoticeToasts } from './UpdateNoticeToasts';

const LONGER_THAN_A_TOAST_MS = 10_000;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetUpdateNoticesForTests();
});

function installUpdater(answers?: DesktopBridgeStandInAnswers) {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers,
    otherMembers: { platform: 'darwin', cliCommandName: 'openknowledge' },
  });
  installUpdateNoticesBridge();
  return bridge;
}

function startApp(answers?: DesktopBridgeStandInAnswers) {
  const bridge = installUpdater(answers);
  renderWithI18n(
    <>
      <input aria-label="Draft" />
      <BaseToaster />
      <UpdateNoticeToasts />
    </>,
  );
  return bridge;
}

const tray = page.getByRole('region', { name: 'Notifications', exact: true });
const notice = (text: string) => tray.getByRole('dialog').filter({ hasText: text });

async function elapse(ms: number): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await act(() => vi.advanceTimersByTimeAsync(0));
}

async function nextFrames(): Promise<void> {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

function toastFor(text: string): HTMLElement | undefined {
  return shownNoticeCards().find((card) => card.textContent?.includes(text));
}

test('update progress stays without a close button; a ready update, a paused update and a failed install with its actions stay until closed; and a plain result or failure closes on its own', async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const bridge = startApp();

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }));
  await elapse(LONGER_THAN_A_TOAST_MS);
  const progress = toastFor('Getting the latest version…');
  if (!progress) throw new Error('The update progress notice disappeared');
  expect(within(progress).getByRole('status', { name: 'Loading' })).toBeTruthy();
  expect(progress?.querySelector('[aria-label="Close toast"]')).toBeNull();
  expect(within(progress).queryAllByRole('button')).toEqual([]);

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await vi.waitFor(() => expect(toastFor('Getting the latest version…')).toBeUndefined());
  await elapse(LONGER_THAN_A_TOAST_MS);
  const ready = toastFor('Version 9.9.9 is ready');
  if (!ready) throw new Error('The ready update disappeared');
  expect(within(ready).queryByRole('status', { name: 'Loading' })).toBeNull();
  expect(ready?.querySelector('button[aria-label="Close toast"]')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Relaunch' })).toBeTruthy();

  act(() => bridge.updateEvents.relaunchFailed({ version: '9.9.9', message: 'disk full' }));
  const failure = 'Relaunch failed — please restart manually: disk full';
  await vi.waitFor(() => expect(toastFor(failure)?.dataset.type).toBe('error'));
  await elapse(LONGER_THAN_A_TOAST_MS);
  await vi.waitFor(() => expect(toastFor(failure)).toBeUndefined());
  await vi.waitFor(() =>
    expect(shownNoticeCards().some((card) => card.textContent?.includes('is ready'))).toBe(true),
  );

  act(() =>
    bridge.updateEvents.relaunchFailed({ version: '9.9.9', reason: 'settings-unreadable' }),
  );
  const paused = "Automatic updates are paused until this device's settings file can be read.";
  await vi.waitFor(() => expect(toastFor(paused)?.dataset.type).toBe('error'));
  await elapse(LONGER_THAN_A_TOAST_MS);
  const pausedToast = toastFor(paused) as HTMLElement;
  expect(pausedToast).toBeDefined();
  await userEvent.click(within(pausedToast).getByRole('button', { name: 'Close toast' }));
  await commands.parkPointerOutsideViewport();
  await vi.waitFor(() => expect(toastFor(paused)).toBeUndefined());
  expect(getNoticesSnapshot().some((notice) => t(notice.body) === paused)).toBe(false);

  act(() =>
    bridge.updateEvents.relaunchFailed({
      version: '9.9.9',
      downloadUrl: 'https://example.test/download/9.9.9',
    }),
  );
  const installFailed = "Couldn't install version 9.9.9";
  await vi.waitFor(() => expect(toastFor(installFailed)?.dataset.type).toBe('error'));
  await elapse(LONGER_THAN_A_TOAST_MS);
  const stillShown = toastFor(installFailed) as HTMLElement;
  expect(within(stillShown).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(within(stillShown).getByRole('link', { name: 'Download' })).toBeTruthy();
  await userEvent.click(within(stillShown).getByRole('button', { name: 'Close toast' }));
  await commands.parkPointerOutsideViewport();
  await vi.waitFor(() => expect(toastFor(installFailed)).toBeUndefined());

  act(() => bridge.updateEvents.downloaded({ version: null }));
  await act(async () => {
    bridge.updateEvents.whatsNew({ version: '9.9.9', releaseUrl: 'https://example.test/9.9.9' });
  });
  const updated = 'Updated to version 9.9.9';
  const card = toastFor(updated);
  expect(card?.dataset.type).toBe('success');
  expect(card?.textContent).not.toContain('/mcp');
  await elapse(2_500);
  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('es'));
  const translated = 'Actualizado a la versión 9.9.9';
  expect(toastFor(translated)).toBe(card);
  await elapse(1_499);
  expect(toastFor(translated)).toBe(card);
  await elapse(1);
  expect(toastFor(translated)).toBeUndefined();
  expect(bridge.requests.dismissWhatsNew).toContain('9.9.9');
  expect(getNoticesSnapshot()).toEqual([]);
});

test('reconnection steps stay through the timeout and opening release notes until closed', async () => {
  await commands.parkPointerOutsideViewport();
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const bridge = startApp({ openExternal: async () => {} });
  const releaseUrl = 'https://example.test/1.4.2';
  act(() => bridge.updateEvents.whatsNew({ version: '1.4.2', releaseUrl, reconnectAiTools: true }));
  const updated = notice('Updated to version 1.4.2');
  await expect.element(updated).toBeVisible();
  const steps = updated.getByText(
    /Claude Code.*\/mcp.*OpenKnowledge.*Reconnect.*Restart other AI tools/,
  );
  await expect.element(steps).toBeVisible();
  await expect.element(updated.getByText('/mcp', { exact: true })).toHaveAttribute('dir', 'ltr');
  await elapse(LONGER_THAN_A_TOAST_MS);
  await updated.getByRole('link', { name: "What's new" }).click();
  await expect.poll(() => bridge.requests.openExternal).toEqual([releaseUrl]);
  expect(bridge.requests.dismissWhatsNew).toEqual([]);
  await expect.element(steps).toBeVisible();
  await updated.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(updated).not.toBeInTheDocument();
  expect(bridge.requests.dismissWhatsNew).toEqual(['1.4.2']);
});

test('an update toast that arrives while a person types leaves the caret where it was', async () => {
  const bridge = startApp();
  const draft = page.getByRole('textbox', { name: 'Draft' });
  await draft.click();
  await userEvent.keyboard('half ');
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await expect.element(notice('Version 9.9.9 is ready')).toBeVisible();
  await userEvent.keyboard('written');
  await expect.element(draft).toHaveValue('half written');
});

test('settings from a newer build offer a reset that stays until it can be tried again when it fails', async () => {
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  let failing = true;
  const bridge = startApp({
    stateQuery: () => ({
      schemaIncompatibility: { currentBuild: '0.9.0', persistedSchemaVersion: 7, maxSupported: 6 },
    }),
    resetIncompatible: () =>
      failing ? Promise.reject(new Error('disk full')) : Promise.resolve(undefined),
  });
  const newerBuild = 'saved by a newer build than this one (v0.9.0)';
  const failure = 'Recovery action failed — please try again: disk full';
  const expectStaysUntilClosed = async (text: string) => {
    await expect.element(notice(text)).toBeVisible();
    await page.getByRole('textbox', { name: 'Draft' }).click();
    await commands.parkPointerOutsideViewport();
    await elapse(LONGER_THAN_A_TOAST_MS);
    const close = toastFor(text)?.querySelector('[aria-label="Close toast"]');
    expect(close, 'still shown, and can be closed').toBeInstanceOf(HTMLElement);
  };
  await expectStaysUntilClosed(newerBuild);
  await notice(newerBuild).getByRole('button', { name: 'Reset to defaults' }).click();

  await expectStaysUntilClosed(failure);
  expect(toastFor(failure)?.dataset.type).toBe('error');
  failing = false;
  await notice(failure).getByRole('button', { name: 'Reset to defaults' }).click();
  await expect.element(notice(failure)).not.toBeInTheDocument();
  expect(bridge.requests.resetIncompatible).toBe(2);
});

test('a link in a notice closes it once the page opens, and says so and stays when it cannot open', async () => {
  let refuse = true;
  const bridge = startApp({
    openExternal: () => {
      if (refuse) throw new Error('OS opener unavailable');
    },
  });
  act(() =>
    bridge.updateEvents.relaunchFailed({ version: '9.9.9', downloadUrl: 'https://example.test/a' }),
  );
  const failed = notice("Couldn't install version 9.9.9");
  await failed.getByRole('link', { name: 'Download' }).click();
  await expect.element(failed.getByText("Couldn't open the link.")).toBeVisible();
  refuse = false;
  await failed.getByRole('link', { name: 'Download' }).click();
  await expect.element(failed).not.toBeInTheDocument();
  expect(bridge.requests.openExternal).toEqual([
    'https://example.test/a',
    'https://example.test/a',
  ]);

  act(() => bridge.updateEvents.stuckHint({ downloadUrl: 'https://example.test/b' }));
  const paused = notice('Updates paused');
  await expect.element(paused.getByRole('button', { name: 'Close toast' })).toBeVisible();
  await paused.getByRole('link', { name: 'Download' }).click();
  await expect.element(paused).not.toBeInTheDocument();
  expect(bridge.requests.openExternal.at(-1)).toBe('https://example.test/b');

  act(() =>
    bridge.updateEvents.whatsNew({ version: '9.9.10', releaseUrl: 'https://example.test/c' }),
  );
  const updated = notice('Updated to version 9.9.10');
  const notes = updated.getByRole('link', { name: "What's new" });
  await expect.element(notes).toHaveAccessibleDescription('Opens in your browser');
  await notes.click();
  await expect.element(updated).not.toBeInTheDocument();
  expect(bridge.requests.openExternal.at(-1)).toBe('https://example.test/c');
  expect(bridge.requests.dismissWhatsNew).toEqual(['9.9.10']);
});

test('a failure takes the ready update’s place, follows the app language, and gives it back undismissed', async () => {
  const bridge = startApp({ relaunchNow: () => new Promise(() => {}) });
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  const ready = notice('Version 9.9.9 is ready');
  await expect.element(ready).toBeVisible();
  act(() =>
    bridge.updateEvents.relaunchFailed({ version: '9.9.9', downloadUrl: 'https://example.test/a' }),
  );
  await expect.element(notice("Couldn't install version 9.9.9")).toBeVisible();
  await expect.element(ready).not.toBeInTheDocument();

  onTestFinished(() => dynamicActivate('en'));
  await act(() => dynamicActivate('es'));
  const translated = page.getByRole('dialog', { name: 'No se pudo instalar la versión 9.9.9' });
  await expect
    .element(translated.getByRole('button', { name: 'Inténtalo de nuevo' }))
    .toBeVisible();
  await expect.element(translated.getByRole('link', { name: 'Descargar' })).toBeVisible();
  await translated.getByRole('button', { name: 'Cerrar notificación' }).click();

  const restored = page.getByRole('dialog', { name: 'La versión 9.9.9 está lista' });
  await expect.element(restored).toBeVisible();
  expect(bridge.requests.dismissDownloaded).toEqual([]);
  await restored.getByRole('button', { name: 'Reiniciar' }).click();
  expect(bridge.requests.relaunchNow).toBe(1);
});

test('a failure that names a long path wraps inside its toast', async () => {
  const bridge = startApp();
  const path = `/Users/someone/${'a'.repeat(400)}/OpenKnowledge.app`;
  act(() => bridge.updateEvents.relaunchFailed({ version: '9.9.9', message: path }));
  const failure = notice(path);
  const text = failure.getByText(`Relaunch failed — please restart manually: ${path}`);
  await expect.element(text).toBeVisible();
  const words = document.createRange();
  words.selectNodeContents(text.element());
  const card = failure.element().getBoundingClientRect();
  const lines = [...words.getClientRects()];
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) {
    expect(line.left).toBeGreaterThanOrEqual(card.left);
    expect(line.right).toBeLessThanOrEqual(card.right);
  }
});

test('closing the ready update tells the updater, so it is not offered again', async () => {
  const bridge = startApp();
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  const ready = notice('Version 9.9.9 is ready');
  await ready.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(ready).not.toBeInTheDocument();
  expect(bridge.requests.dismissDownloaded).toEqual(['9.9.9']);
});

test('Relaunch shows progress, a relaunch that fails can be tried again, and the progress goes when nothing was pending', async () => {
  const first = Promise.withResolvers<OkUpdateRelaunchResult>();
  let reply = first;
  const bridge = startApp({ relaunchNow: () => reply.promise });
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await notice('Version 9.9.9 is ready').getByRole('button', { name: 'Relaunch' }).click();
  const pending = notice('Relaunching to update…');
  await expect.element(pending).toBeVisible();
  expect(bridge.requests.relaunchNowOptions, 'asked without stopping agents').toEqual([undefined]);

  first.reject(new Error('disk full'));
  const failed = notice("Couldn't start the update. Try again.");
  await expect.element(failed).toBeVisible();
  await expect.element(pending).not.toBeInTheDocument();
  reply = Promise.withResolvers<OkUpdateRelaunchResult>();
  await failed.getByRole('button', { name: 'Try again' }).click();
  await expect.element(pending).toBeVisible();
  expect(bridge.requests.relaunchNowOptions).toEqual([undefined, undefined]);
  reply.resolve({ ok: true, status: 'not-pending' });
  await expect.element(pending).not.toBeInTheDocument();
});

test("the download shows its real progress in one card, and the ready card's What's new opens the notes without closing it", async () => {
  const bridge = startApp({ openExternal: async () => {} });
  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.8' }));
  act(() => bridge.updateEvents.downloadProgress({ version: '9.9.9', percent: 12 }));
  const downloading = notice('Downloading version 9.9.9');
  const bar = downloading.getByRole('progressbar', { name: 'Download progress' });
  await expect.element(bar).toHaveAttribute('aria-valuenow', '12');
  expect(downloading.getByRole('button', { name: 'Close toast' }).elements()).toEqual([]);

  act(() => bridge.updateEvents.downloadProgress({ version: '9.9.9', percent: 64 }));
  await expect.element(bar).toHaveAttribute('aria-valuenow', '64');
  await expect.element(downloading.getByText('64%', { exact: true })).toBeVisible();
  expect(downloading.elements()).toHaveLength(1);

  act(() => bridge.updateEvents.relaunching({ version: '9.9.9' }));
  await expect.element(notice('Relaunching to update…')).toBeVisible();
  await expect.element(downloading).not.toBeInTheDocument();

  act(() => bridge.updateEvents.downloaded({ version: '9.9.10' }));
  const ready = notice('Version 9.9.10 is ready');
  await ready.getByRole('link', { name: "What's new" }).click();
  await expect
    .poll(() => bridge.requests.openExternal)
    .toEqual(['https://github.com/inkeep/openknowledge/releases/tag/v9.9.10']);
  await act(async () => {});
  expect(toastFor('Version 9.9.10 is ready'), 'still shown').toBeDefined();
  expect(bridge.requests.dismissDownloaded).toEqual([]);
});

test('an update toast leaves with its host without closing the notice, and a remount shows whichever notice is live then', async () => {
  const bridge = installUpdater();
  const tree = (mounted: boolean) => (
    <StrictMode>
      <BaseToaster />
      {mounted ? <UpdateNoticeToasts /> : null}
    </StrictMode>
  );
  const view = renderWithI18n(tree(true));
  const progress = 'Getting the latest version…';

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }));
  await vi.waitFor(() => expect(toastFor(progress)).toBeDefined());
  await nextFrames();
  expect(toastFor(progress)).toBeDefined();

  view.rerender(tree(false));
  await vi.waitFor(() => expect(toastFor(progress)).toBeUndefined());
  await nextFrames();
  expect(getNoticesSnapshot().some((notice) => t(notice.body) === progress)).toBe(true);

  view.rerender(tree(true));
  await vi.waitFor(() => expect(toastFor(progress)).toBeDefined());

  view.rerender(tree(false));
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  view.rerender(tree(true));
  await vi.waitFor(() => expect(toastFor('Version 9.9.9 is ready')).toBeDefined());
  await nextFrames();
  expect(toastFor(progress)).toBeUndefined();
  expect(toastFor('Version 9.9.9 is ready')).toBeDefined();
});

describe('an update that waits for agents', () => {
  const HERE = brainIdOf('11111111-2222-4333-8444-555555555555');
  const ELSEWHERE = brainIdOf('6fa459ea-ee8a-4ca4-894e-db77e160355e');
  const working = (threadId: string, title: string, projectId: string): OkUpdateWaitingChat => ({
    threadId,
    title,
    why: 'working',
    brain: { kind: 'folder', projectId },
  });
  const card = notice('Update installs when your agents finish');

  function brainIdOf(value: string) {
    const id = parseDeviceBrainId(value);
    if (id === undefined) throw new Error('the fixture brain id was refused');
    return id;
  }

  function show(brainId: ReturnType<typeof brainIdOf>) {
    act(() => enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:45123' }));
  }

  function startWaiting() {
    show(HERE);
    const bridge = startApp({ relaunchNow: () => ({ ok: true, status: 'installing' }) });
    const waitFor = (...chats: OkUpdateWaitingChat[]) =>
      act(() =>
        bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'waiting', chats }),
      );
    return { bridge, waitFor };
  }

  test('a chat of the brain on screen opens from its row, and the rows follow a brain switch', async () => {
    const { waitFor } = startWaiting();
    const shown = getShownBrain();
    if (shown?.kind !== 'local') throw new Error('The window should show a local brain');
    const opened: string[] = [];
    onTestFinished(
      subscribeToOpenAgentChatRequests((chatId) => opened.push(chatId), brainKey(shown.brain)),
    );
    waitFor(working('here-1', 'Tidy the notes', HERE), {
      ...working('there-1', 'Draft the brief', ELSEWHERE),
      why: 'needs-you',
    });
    await expect.element(card.getByText('Working', { exact: true })).toBeVisible();
    await expect.element(card.getByText('Waiting on you', { exact: true })).toBeVisible();
    const here = card.getByRole('button', { name: /Tidy the notes/ });
    const there = card.getByRole('button', { name: /Draft the brief/ });
    await here.click();
    expect(opened).toEqual(['here-1']);
    expect(there.elements()).toEqual([]);

    show(ELSEWHERE);
    await expect.element(there).toBeVisible();
    await expect.element(here).not.toBeInTheDocument();
    await expect.element(card.getByText('Tidy the notes')).toBeVisible();
  });

  test('a chat that finishes while its row has keyboard focus hands focus to the next row, then to the card', async () => {
    const { waitFor } = startWaiting();
    const second = working('second', 'Second chat', HERE);
    waitFor(working('first', 'First chat', HERE), second);
    const firstRow = card.getByRole('button', { name: /First chat/ });
    const secondRow = card.getByRole('button', { name: /Second chat/ });
    await expect.element(firstRow).toBeVisible();
    act(() => firstRow.element().focus());

    waitFor(second);
    await expect.element(firstRow).not.toBeInTheDocument();
    await expect.element(secondRow).toHaveFocus();

    waitFor(working('elsewhere', 'Elsewhere', ELSEWHERE));
    await expect.element(secondRow).not.toBeInTheDocument();
    await expect.element(card.getByText('Elsewhere', { exact: true })).toBeVisible();
    await expect.element(card).toHaveFocus();
  });

  test('Relaunch now works from the keyboard, and the notice becomes progress with nothing to press that goes when the wait ends', async () => {
    const { bridge, waitFor } = startWaiting();
    waitFor(working('first', 'First chat', HERE));
    const now = card.getByRole('button', { name: 'Relaunch now' });
    await expect.element(now).toBeVisible();
    act(() => now.element().focus());
    await userEvent.keyboard('{Enter}');
    expect(bridge.requests.relaunchNowOptions).toEqual([{ agents: 'stop' }]);

    act(() =>
      bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'stopping', chats: [] }),
    );
    const stopping = notice('Stopping agents…');
    await expect.element(stopping).toBeVisible();
    await expect.element(card).not.toBeInTheDocument();
    expect(stopping.getByRole('button').elements()).toEqual([]);

    act(() =>
      bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'ended', chats: [] }),
    );
    await expect.element(stopping).not.toBeInTheDocument();
  });

  test('Cancel calls the update off from the notice, and from the card a closed notice leaves behind, also while About offers the update', async () => {
    const { bridge, waitFor } = startWaiting();
    const endWait = () =>
      act(() =>
        bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'ended', chats: [] }),
      );
    act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
    waitFor(working('first', 'First chat', HERE));
    await card.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(bridge.requests.cancelRelaunch).toBe(1);
    endWait();
    await expect.element(card).not.toBeInTheDocument();

    const leaveAbout = hostPageUpdateOffer();
    onTestFinished(leaveAbout);
    waitFor(working('first', 'First chat', HERE));
    await card.getByRole('button', { name: 'Close toast' }).click();
    const left = notice('Installs when your agents finish.');
    await left.getByRole('button', { name: 'Cancel update' }).click();
    expect(bridge.requests.cancelRelaunch).toBe(2);
    expect(bridge.requests.dismissDownloaded).toEqual([]);

    act(() => leaveAbout());
    endWait();
    const ready = notice('Relaunch to finish.');
    await expect.element(ready).toBeVisible();
    expect(ready.getByRole('button', { name: 'Cancel update' }).elements()).toEqual([]);
  });
});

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
  const bridge = startApp({ checkNow: () => {} });
  await ask();
  expect(bridge.requests.checkNowReports).toEqual(['page']);
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  const checking = await onlyToast('Checking for updates…');
  expect(within(checking).queryAllByRole('button')).toEqual([]);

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
  const bridge = startApp({ checkNow: () => {} });
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  await onlyToast('Checking for updates…');
  settle(bridge, outcome);
  expect(controls(await onlyToast(says)).sort()).toEqual(offers.sort());
});

test('a one-line answer sits in the middle of its toast, with the blob evenly spaced and level with the close button', async () => {
  await document.fonts.ready;
  const bridge = startApp({ checkNow: () => {} });
  await ask();
  settle(bridge, { kind: 'none-newer' });
  const card = await onlyToast('No newer version was found.');
  const cardBox = card.getBoundingClientRect();
  const text = within(card)
    .getByRole('heading', { name: 'No newer version was found.' })
    .getBoundingClientRect();
  const close = within(card).getByRole('button', { name: 'Close toast' }).getBoundingClientRect();
  const drawing = card.querySelector('[data-slot="update-blob"]');
  const blob = drawing?.getBoundingClientRect();
  const body = drawing?.querySelector('[data-part="fill"]')?.getBoundingClientRect();
  if (blob === undefined || body === undefined) throw new Error('The toast shows no blob');
  const middle = ({ top, height }: DOMRect) => top + height / 2;
  expect(cardBox.height).toBeGreaterThan(0);
  expect(middle(text)).toBeCloseTo(middle(cardBox), 0);
  expect(middle(blob)).toBeCloseTo(middle(cardBox), 0);
  expect(middle(close)).toBeCloseTo(middle(cardBox), 0);
  const spaceMiddle = (cardBox.left + card.clientLeft + text.left) / 2;
  expect(body.left + body.width / 2).toBeCloseTo(spaceMiddle, 0);
});

test('a download that fails after its toast was closed still says so, and Check again asks again', async () => {
  const bridge = startApp({ checkNow: () => {} });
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
  const bridge = startApp({ checkNow: () => {} });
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
  const bridge = startApp({ checkNow: () => {} });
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
  const bridge = startApp({ checkNow: () => {} });
  await ask();
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  settle(bridge, { kind: 'downloading', version: '9.9.9' }, '9.9.9');
  await onlyToast('Downloading version 9.9.9');
  settle(bridge, outcome);
  await onlyToast(says);
});

test("a download that finishes while another window's check runs gives way to Relaunch", async () => {
  const bridge = startApp({ checkNow: () => {} });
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
  const bridge = startApp({
    checkNow: () => {
      if (!reachable) throw new Error('IPC channel closed');
    },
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
