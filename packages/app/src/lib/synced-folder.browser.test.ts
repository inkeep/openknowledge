import type { CloudSyncedRevealRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { holdDesktopWindowRouter } from '@/cloud-web/desktop-window/window-router';
import { createShellRouter } from '@/cloud-web/router';
import { BaseToaster } from '@/components/ui/base-toast';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { getCloudFolderState, subscribeCloudFolderState } from '@/lib/cloud-folder-state';
import { clients } from '@/lib/data/clients/installed-clients';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  DESKTOP_CLOUD_BRAIN_URL,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  openSyncedFile,
  revealSyncedItem,
  subscribeSyncedFolderActive,
  syncedFolderActive,
  useSyncedFolderActive,
} from '@/lib/synced-folder';
import type { Notice } from '@/lib/toast';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const { errorNotices, infoNotices } = vi.hoisted(() => ({
  errorNotices: vi.fn<(notice: Notice) => void>(),
  infoNotices: vi.fn<(notice: Notice) => void>(),
}));
vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') errorNotices(notice);
        if (notice.tone === 'info') infoNotices(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

const FOLDER_MISSING = 'Folder not found. Locate it in Folder sync settings.';
const NOT_SYNCING = "This folder isn't syncing right now";
const FAILED = "Folder sync couldn't do that. Try again.";

let host: DesktopCloudHost | null = null;
const stops: (() => void)[] = [];

function install(options: Parameters<typeof installDesktopCloudHost>[0]): DesktopCloudHost {
  host = installDesktopCloudHost(options);
  return host;
}

function missingFolderWindow(windowKind: 'main' | 'note') {
  const fake = installSettingsApi({
    workspaces: [{ workspaceId: 'workspace', name: 'Team', alias: 'team' }],
    brains: [
      {
        brainId: DESKTOP_CLOUD_BRAIN_ID,
        workspaceId: 'workspace',
        name: 'Field notes',
        alias: 'field-notes',
      },
    ],
  });
  onTestFinished(fake.uninstall);
  const history = createMemoryHistory({ initialEntries: ['/team/field-notes/#/notes/plan'] });
  const router = createShellRouter({ clients: clients(), history, windowKind });
  onTestFinished(() => history.destroy());
  holdDesktopWindowRouter(router);
  switchBrainScope({ brainPath: '/team/field-notes' });
  const cloud = install({ bound: true, agent: 'running' });
  Object.defineProperty(window.okDesktop, 'windowKind', { value: windowKind });
  const shown = getShownBrain();
  if (shown?.kind !== 'cloud') throw new Error('the desktop fixture did not open a Cloud brain');
  const account = { ...SETTINGS_API_ACCOUNT, id: shown.brain.account.accountId };
  fake.account = account;
  cloud.endpoint.answerLocal('account.get', () => ({
    kind: 'signed_in',
    cloudOrigin: shown.brain.account.server,
    accountId: account.id,
    email: account.email,
    saved: true,
  }));
  cloud.answerSyncedReveal({ ok: false, reason: 'folder-missing' });
  return { history, shown };
}

function focusNoticeTray() {
  const view = renderWithI18n(createElement(BaseToaster));
  const tray = view.getByRole('region', { name: 'Notifications' });
  act(() => tray.focus());
  expect(tray).toHaveFocus();
}

function activateFolderSettingsNotice() {
  return page
    .getByRole('dialog', { name: FOLDER_MISSING })
    .getByRole('button', { name: 'Open settings' })
    .click();
}

function watch(): { readonly notified: () => number } {
  let count = 0;
  stops.push(
    subscribeSyncedFolderActive(() => {
      count += 1;
    }),
  );
  return { notified: () => count };
}

function installLocalWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      config: {
        apiOrigin: 'http://127.0.0.1:5200',
        projectKind: 'local',
        capabilities: { localFs: true },
      },
      cloud: {
        getFolderState: async () => {
          throw new Error('a local window has no cloud folder');
        },
        backgroundHost: {
          status: async () => 'running',
          onStatus: () => () => {},
        },
      },
    },
  });
}

async function folderStateRead(): Promise<void> {
  await vi.waitFor(() => expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)).toBeDefined());
}

afterEach(() => {
  toast.clearAll();
  infoNotices.mockClear();
  errorNotices.mockClear();
  for (const stop of stops.splice(0)) stop();
  host?.uninstall();
  host = null;
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
});

describe('whether the shown brain has a synced folder on this computer', () => {
  test('a bound cloud window whose sync agent runs reads as synced once both have been read', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    const release = cloud.holdAgentStatusReads();
    watch();
    await folderStateRead();
    expect(syncedFolderActive()).toBe(false);
    await release();
    expect(syncedFolderActive()).toBe(true);
  });

  test('an unbound cloud window reads as not synced until folder sync turns on', async () => {
    const cloud = install({ bound: false, agent: 'running' });
    watch();
    await folderStateRead();
    expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)).toBeNull();
    expect(syncedFolderActive()).toBe(false);
    cloud.setBound(true);
    expect(syncedFolderActive()).toBe(true);
  });

  test('a bound cloud window whose sync agent is not running reads as not synced until it runs', async () => {
    const cloud = install({ bound: true, agent: 'could-not-start' });
    watch();
    await folderStateRead();
    expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)).not.toBeNull();
    expect(syncedFolderActive()).toBe(false);
    cloud.setAgent('running');
    expect(syncedFolderActive()).toBe(true);
  });

  test('a cloud window without a background host bridge reads as not synced', async () => {
    install({ bound: true });
    watch();
    stops.push(subscribeCloudFolderState(DESKTOP_CLOUD_BRAIN_URL, () => {}));
    await folderStateRead();
    expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)).not.toBeNull();
    expect(syncedFolderActive()).toBe(false);
  });

  test.each([
    ['a local brain window', installLocalWindow],
    ['a browser window without the desktop bridge', () => {}],
  ])('%s reads as not synced', async (_window, open) => {
    open();
    watch();
    await Promise.resolve();
    expect(syncedFolderActive()).toBe(false);
  });

  test('nothing listening reads as not synced even after a synced window was seen', async () => {
    install({ bound: true, agent: 'running' });
    const stop = subscribeSyncedFolderActive(() => {});
    await vi.waitFor(() => expect(syncedFolderActive()).toBe(true));
    stop();
    expect(syncedFolderActive()).toBe(false);
  });

  test('a binding the system paused stays synced while the agent runs', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    watch();
    await vi.waitFor(() => expect(syncedFolderActive()).toBe(true));
    cloud.setBound(true, { pauseReason: 'signed-out' });
    expect(getCloudFolderState(DESKTOP_CLOUD_BRAIN_URL)?.pauseReason).toBe('signed-out');
    expect(syncedFolderActive()).toBe(true);
  });

  test('an agent status read that lands after a newer status event does not overwrite it', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    const release = cloud.holdAgentStatusReads();
    watch();
    await folderStateRead();
    cloud.setAgent('could-not-start');
    await release();
    expect(syncedFolderActive()).toBe(false);
  });

  test('an agent status read that lands after everyone stopped listening is dropped', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    const release = cloud.holdAgentStatusReads();
    const stop = subscribeSyncedFolderActive(() => {});
    await folderStateRead();
    stop();
    await release();
    expect(syncedFolderActive()).toBe(false);
  });

  test('the React hook follows each folder and agent change', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    const { result } = renderHook(() => useSyncedFolderActive());
    await vi.waitFor(() => expect(result.current).toBe(true));
    act(() => cloud.setBound(false));
    expect(result.current).toBe(false);
    act(() => cloud.setBound(true));
    expect(result.current).toBe(true);
    act(() => cloud.setAgent('could-not-start'));
    expect(result.current).toBe(false);
    act(() => cloud.setAgent('running'));
    expect(result.current).toBe(true);
  });
});

describe('revealing and opening a synced item', () => {
  test('reveal asks main for exactly the chosen item and reports success quietly', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    const result = await revealSyncedItem({ kind: 'document', documentPath: 'notes/plan.md' });
    expect(result).toEqual({ ok: true });
    expect(cloud.syncedReveals).toEqual([{ kind: 'document', documentPath: 'notes/plan.md' }]);
    expect(infoNotices).not.toHaveBeenCalled();
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test.each([
    ['not-in-folder', 'info', "This item isn't on this computer yet"],
    ['not-bound', 'info', NOT_SYNCING],
    ['path-escape', 'error', "This path points outside the folder, so it's left alone"],
    ['disk', 'error', "Couldn't read photo.png."],
    ['busy', 'error', 'Folder sync is busy. Try again in a moment.'],
    ['error', 'error', FAILED],
  ] satisfies [CloudSyncedRevealRefusal, 'info' | 'error', string][])(
    'a reveal refused as %s shows one short message, and the folder still reads as synced',
    async (reason, tone, message) => {
      const cloud = install({ bound: true, agent: 'running' });
      watch();
      await vi.waitFor(() => expect(syncedFolderActive()).toBe(true));
      cloud.answerSyncedReveal({ ok: false, reason });
      const result = await revealSyncedItem({ kind: 'asset', relPath: 'img/photo.png' });
      expect(result).toEqual({ ok: false, reason });
      const [shown, other] =
        tone === 'info' ? [infoNotices, errorNotices] : [errorNotices, infoNotices];
      expect(shown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: message }));
      expect(other).not.toHaveBeenCalled();
      expect(cloud.syncedReveals).toEqual([{ kind: 'asset', relPath: 'img/photo.png' }]);
      expect(syncedFolderActive()).toBe(true);
    },
  );

  test('a reveal refused because the folder is missing offers a way to the folder sync settings', async () => {
    const { history } = missingFolderWindow('main');
    focusNoticeTray();
    const result = await revealSyncedItem({ kind: 'asset', relPath: 'img/photo.png' });
    expect(result).toEqual({ ok: false, reason: 'folder-missing' });
    expect(infoNotices).not.toHaveBeenCalled();
    expect(errorNotices).toHaveBeenCalledTimes(1);
    await activateFolderSettingsNotice();
    await expect
      .poll(() => `${history.location.pathname}${history.location.search}`)
      .toBe('/team/field-notes/?settings=folder-sync');
  });

  test("a missing-folder notice cannot leave another brain when that brain's edits cannot be saved", async () => {
    const { history, shown } = missingFolderWindow('main');
    focusNoticeTray();
    await revealSyncedItem({ kind: 'asset', relPath: 'img/photo.png' });
    const secondBrainId = parseCloudBrainId('33333333-3333-4333-8333-333333333333');
    if (secondBrainId === undefined) throw new Error('the second brain ID was refused');
    const secondPath = '/team/another-brain/';
    history.push(secondPath);
    switchBrainScope({ brainPath: '/team/another-brain' });
    enterBrain({ brain: { ...shown.brain, brainId: secondBrainId }, name: 'Another brain' });
    const save = vi.fn(async () => {
      throw new Error('Disk full');
    });
    onTestFinished(registerBrainSessionRecovery({ save, resume: () => {} }));
    await activateFolderSettingsNotice();
    await expect
      .poll(() => ({
        path: history.location.pathname,
        lastNotice: errorNotices.mock.lastCall?.[0].title,
      }))
      .toEqual({
        path: secondPath,
        lastNotice:
          'Your edits could not be saved on this device. Try again before closing this window, or your unsaved edits will be lost.',
      });
    expect(save).toHaveBeenCalledOnce();
  });

  test('a missing-folder notice in a note window leaves the note in place', async () => {
    const { history } = missingFolderWindow('note');
    focusNoticeTray();
    await revealSyncedItem({ kind: 'asset', relPath: 'img/photo.png' });
    expect(errorNotices).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: FOLDER_MISSING }),
    );
    const card = page.getByRole('dialog', { name: FOLDER_MISSING });
    await expect.element(card).toBeVisible();
    expect(card.getByRole('button', { name: 'Open settings' }).elements()).toHaveLength(0);
    expect(history.location.pathname).toBe('/team/field-notes/');
    expect(history.location.hash).toBe('#/notes/plan');
  });

  test('an open the OS could not hand off names the file instead of blaming cloud sync', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    cloud.answerSyncedOpen({ ok: false, reason: 'disk' });
    const plan = { kind: 'document', documentPath: 'notes/plan.md' } as const;
    await expect(openSyncedFile(plan)).resolves.toEqual({ ok: false, reason: 'disk' });
    expect(cloud.syncedOpens).toEqual([plan]);
    expect(errorNotices).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'Could not open plan.md. Try opening it manually.' }),
    );
  });

  test('a reveal of the folder root that hits a disk error shows the generic message', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    cloud.answerSyncedReveal({ ok: false, reason: 'disk' });
    await revealSyncedItem({ kind: 'root' });
    expect(errorNotices).toHaveBeenCalledWith(expect.objectContaining({ title: FAILED }));
  });

  test('an open the safe-open check refused comes back to the caller with no message', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    cloud.answerSyncedOpen({ ok: false, reason: 'extension-blocked' });
    const result = await openSyncedFile({ kind: 'asset', relPath: 'img/logo.svg' });
    expect(result).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(infoNotices).not.toHaveBeenCalled();
    expect(errorNotices).not.toHaveBeenCalled();
  });

  test.each([
    ['reveal', () => revealSyncedItem({ kind: 'folder', relPath: 'notes' })],
    ['open', () => openSyncedFile({ kind: 'document', documentPath: 'notes/plan.md' })],
  ] as const)(
    'a %s whose call to main fails shows the generic message and does not throw',
    async (_action, choose) => {
      const cloud = install({ bound: true, agent: 'running' });
      const failure = new Error('main went away');
      cloud.answerSyncedReveal(failure);
      cloud.answerSyncedOpen(failure);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());

      await expect(choose()).resolves.toEqual({ ok: false, reason: 'bridge-failed' });
      expect(cloud.syncedReveals.length + cloud.syncedOpens.length).toBe(1);
      expect(errorNotices).toHaveBeenCalledWith(expect.objectContaining({ title: FAILED }));
    },
  );

  test('a reveal answered "not running" turns the signal off until the agent status changes', async () => {
    const cloud = install({ bound: true, agent: 'running' });
    const watcher = watch();
    await vi.waitFor(() => expect(syncedFolderActive()).toBe(true));
    cloud.answerSyncedReveal({ ok: false, reason: 'not-running' });
    const before = watcher.notified();
    await revealSyncedItem({ kind: 'root' });
    expect(infoNotices).toHaveBeenCalledWith(expect.objectContaining({ title: NOT_SYNCING }));
    expect(syncedFolderActive()).toBe(false);
    expect(watcher.notified()).toBeGreaterThan(before);
    cloud.setBound(true);
    expect(syncedFolderActive()).toBe(false);
    cloud.setAgent('connecting');
    expect(syncedFolderActive()).toBe(false);
    cloud.setAgent('running');
    expect(syncedFolderActive()).toBe(true);
  });
});
