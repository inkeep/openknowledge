import type {
  BackgroundHostIconPlace,
  CloudFolderBindResult,
  CloudFolderBranchRequest,
  CloudFolderGitCoverage,
  CloudFolderSafety,
  CloudFolderState,
  CloudFolderSuggestion,
  CloudFolderUnbindResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetBrainSwitchForTests } from '@/cloud-web/brain-switch';
import { SwitchUploadsPrompt } from '@/cloud-web/ShellSwitchFeedback';
import {
  BRAIN_URL,
  FOLDER,
  folderState,
  installDesktop,
  openFolderSyncSettings,
  renderFolderSync,
  showCloudBrain,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { appliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { initializeBrainScope } from '@/lib/brain-scope';
import { FOLDER_ATTENTION_DELAY_MS } from '@/lib/folder-link';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { toast } from '@/lib/toast';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { expectDialogSays } from '../kit/dialog-answer.test-helper';
import { FOLDER_LINK_CATCH_UP_MS } from './folder-link-hold';

reduceMotionInThisFile();

type FolderBridge = OkDesktopBridge['cloud'];
const SUGGESTED: CloudFolderSuggestion = { ok: true, folder: FOLDER, source: 'default' };
const CANCELLED: CloudFolderBindResult = {
  ok: false,
  reason: 'cancelled',
  message: 'No folder was chosen.',
};
const REFUSED: CloudFolderBindResult = {
  ok: false,
  reason: 'non-empty',
  message: 'Choose an empty folder, or one this brain synced with before.',
};
const RAW_FOLDER_ERROR = "EACCES: permission denied, realpath '/Volumes/Archive/Picked folder'";
const LOCKED_FOLDER = '/Users/ada/Locked notes';
const UNREADABLE: CloudFolderBindResult = {
  ok: false,
  reason: 'folder-unreadable',
  message: 'That folder could not be read.',
  folder: LOCKED_FOLDER,
};
const CANNOT_READ =
  "OpenKnowledge couldn't read this folder. Check that you can open it, then try again.";
const NOT_THIS_BRAINS =
  "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.";
const TRY_AGAIN = "Folder sync couldn't do that. Try again.";

afterEach(uninstallDesktop);

function mount(
  seed: CloudFolderState | null,
  configure?: (bridge: ReturnType<typeof installDesktop>, desktop: OkDesktopBridge) => void,
  cloud: Partial<FolderBridge> = {},
) {
  const bridge = installDesktop(seed);
  const desktop = window.okDesktop;
  if (desktop === undefined) throw new Error('Missing desktop test bridge');
  configure?.(bridge, desktop);
  Object.assign(desktop.cloud, {
    suggestFolder: async () => SUGGESTED,
    ...cloud,
  });
  renderFolderSync({ badge: false });
  return bridge;
}

function shownPath(): string | null {
  return screen.queryByTestId('folder-sync-path')?.getAttribute('title') ?? null;
}

function statusLine(): string | null {
  return screen.queryByTestId('folder-sync-status')?.textContent ?? null;
}

function shownButtons(): (string | null)[] {
  return screen
    .getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? button.textContent);
}

const NOT_LINKED = "No folder linked. This brain isn't kept as files on this device.";

async function setup() {
  await userEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));
  return within(await screen.findByRole('dialog', { name: 'Choose folder' }));
}

async function openStopSyncing() {
  const opener = await screen.findByRole('button', { name: 'Stop syncing' });
  await userEvent.click(opener);
  const dialog = await screen.findByRole('alertdialog', { name: 'Stop syncing this folder?' });
  return {
    opener,
    dialog,
    confirm: within(dialog).getByRole('button', { name: 'Stop syncing' }),
  };
}

test('a folder read that fails keeps showing loading rows until the host reports a state', async () => {
  const read = Promise.withResolvers<CloudFolderState | null>();
  const bridge = mount(null, (bridge) => bridge.getFolderState.mockReturnValue(read.promise));
  expect(await screen.findByText('Loading')).toBeInTheDocument();
  await act(async () => read.reject(new Error('background process unreachable')));
  expect(screen.getByText('Loading')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Choose folder' })).toBeNull();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  expect(shownButtons()).toEqual(['Choose folder']);
});

test('choosing a folder shows the exact earlier folder, sends one bind for it, and the row shows it linked', async () => {
  const bridge = mount(
    null,
    (bridge) => {
      bridge.bindFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: folderState() });
        return { ok: true, folder: FOLDER };
      });
    },
    {
      suggestFolder: async () => ({
        ok: true,
        folder: FOLDER,
        source: 'earlier',
        unavailableLocation: '/Volumes/Unplugged',
      }),
    },
  );
  expect(
    await screen.findByText(
      'Keep this brain as files on this device, with changes syncing both ways.',
    ),
  ).toBeVisible();
  const dialog = await setup();
  expect(await dialog.findByText(FOLDER)).toBeVisible();
  expect(dialog.getByText('This brain was linked to this folder before.')).toBeVisible();
  expect(dialog.getByText('/Volumes/Unplugged')).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  expect(bridge.bindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL, folder: FOLDER }]]);
  await expect.element(screen.getByRole('button', { name: 'Change folder' })).toBeVisible();
  expect(shownPath()).toBe(FOLDER);
  expect(statusLine()).toBeNull();
  await expect.poll(() => screen.queryByRole('dialog', { name: 'Choose folder' })).toBeNull();
});

test('cancelling setup keeps it closed when a pending folder suggestion arrives', async () => {
  const suggestion = Promise.withResolvers<CloudFolderSuggestion>();
  const suggestFolder = vi.fn<FolderBridge['suggestFolder']>(() => suggestion.promise);
  const bridge = mount(null, undefined, { suggestFolder });
  const opener = await screen.findByRole('button', { name: 'Choose folder' });
  const dialog = await setup();
  expect(dialog.getByRole('status')).toHaveTextContent('Finding a folder');
  expect(suggestFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(opener).toHaveFocus();
  await act(async () => suggestion.resolve(SUGGESTED));
  expect(screen.queryByRole('dialog', { name: 'Choose folder' })).toBeNull();
  expect(opener).toHaveFocus();
  expect(bridge.bindFolder).not.toHaveBeenCalled();
});

test('the picker shows the refused folder with its reason, opens again on Try again for one that could not be read, shows none when the host names none, and stays quiet when it is cancelled', async () => {
  const pickedFolder = '/Volumes/Archive/Meeting notes';
  const picked = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = mount(null, (bridge) => {
    bridge.bindFolder
      .mockReturnValueOnce(picked.promise)
      .mockResolvedValueOnce(UNREADABLE)
      .mockResolvedValueOnce({ ok: false, reason: 'error', message: RAW_FOLDER_ERROR })
      .mockResolvedValueOnce(CANCELLED);
  });
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  const chooser = () => dialog.getByRole('button', { name: 'Choose another folder' });
  await userEvent.click(chooser());
  await expect.element(chooser()).toHaveAttribute('aria-busy', 'true');
  await act(async () =>
    picked.resolve({
      ok: false,
      reason: 'non-empty',
      message: 'Choose an empty folder or an empty cloud brain.',
      folder: pickedFolder,
    }),
  );
  expect(await dialog.findByRole('alert')).toHaveTextContent(NOT_THIS_BRAINS);
  expect(dialog.getByText(pickedFolder)).toBeVisible();
  expect(dialog.queryByText(FOLDER)).toBeNull();
  expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull();

  await userEvent.click(chooser());
  await vi.waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(CANNOT_READ));
  expect(dialog.getByText(LOCKED_FOLDER)).toBeVisible();
  expect(dialog.queryByText(FOLDER)).toBeNull();
  expect(chooser()).toBeEnabled();

  await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
  await vi.waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(TRY_AGAIN));
  expect(dialog.queryByText(/Archive|Locked/)).toBeNull();
  expect(dialog.queryByText(FOLDER)).toBeNull();

  await userEvent.click(chooser());
  expect(await dialog.findByText(FOLDER)).toBeVisible();
  expect(dialog.queryByRole('alert')).toBeNull();
  expect(chooser()).toHaveAttribute('aria-busy', 'false');
  expect(bridge.bindFolder.mock.calls).toEqual(
    Array.from({ length: 4 }, () => [{ projectUrl: BRAIN_URL }]),
  );
});

test('a refused suggested folder keeps its path, says why without the raw error, and Try again asks for the same folder', async () => {
  const bridge = mount(null, (bridge) =>
    bridge.bindFolder.mockResolvedValue({ ok: false, reason: 'error', message: RAW_FOLDER_ERROR }),
  );
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(TRY_AGAIN);
  expect(dialog.queryByText(RAW_FOLDER_ERROR)).toBeNull();
  expect(dialog.getByText(FOLDER)).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Choose another folder' })).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
  const asked = [{ projectUrl: BRAIN_URL, folder: FOLDER }];
  await expect.poll(() => bridge.bindFolder.mock.calls).toEqual([asked, asked]);
});

describe('sync records that cannot be used', () => {
  const BACKUP =
    '/Users/ada/.openknowledge-cloud/backups/11111111-1111-4111-8111-111111111111/2026-12-14T15-00-00.000Z';
  const refused = (pauseReason: 'sync-state-outdated' | 'sync-state-damaged') =>
    folderState({
      phase: 'paused',
      pauseReason,
      syncStateBackup: BACKUP,
      restartable: false,
      automaticRecovery: 'unknown',
    });

  test('an outdated folder says nothing here changed and where the backup is, and its one button chooses a new folder, however often it is refused', async () => {
    const next = '/Users/ada/Documents/Fresh copy';
    const refusal =
      "This folder's sync records can't be used, so nothing was uploaded. Choose a new, empty folder to get the cloud copy.";
    const bridge = mount(refused('sync-state-outdated'), (bridge) =>
      bridge.changeFolder
        .mockResolvedValueOnce({
          ok: false,
          reason: 'error',
          message: refusal,
          advice: 'choose-folder',
        })
        .mockImplementationOnce(async () => {
          bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ folder: next }) });
          return { ok: true, folder: next };
        }),
    );

    const notice = within(await screen.findByRole('alert'));
    expect(notice.getByText('This folder needs a fresh copy from the cloud')).toBeVisible();
    expect(
      notice.getByText(
        "Your files here haven't changed. Download the cloud copy into a new, empty folder, then copy over any changes that are missing.",
      ),
    ).toBeVisible();
    expect(notice.getByText(BACKUP)).toBeVisible();
    expect(notice.getByRole('link', { name: 'How to compare folders' }).getAttribute('href')).toBe(
      'https://openknowledge.com/docs/app/folder-sync#get-a-fresh-copy-from-the-cloud',
    );
    expect(statusLine()).toBe('Paused');
    expect(shownButtons()).toEqual(['Choose new folder', 'Open folder', 'Stop syncing']);

    const choose = notice.getByRole('button', { name: 'Choose new folder' });
    await userEvent.click(choose);
    expect(await notice.findByText(refusal)).toBeVisible();
    await userEvent.click(choose);
    await expect.poll(shownPath).toBe(next);
    expect(screen.queryByTestId('cloud-folder-records-notice')).toBeNull();
    expect(bridge.changeFolder.mock.calls).toEqual([
      [{ projectUrl: BRAIN_URL }],
      [{ projectUrl: BRAIN_URL }],
    ]);
  });

  test('Stop syncing on damaged records says a new, empty folder is needed to sync again', async () => {
    mount(refused('sync-state-damaged'));
    expect(await screen.findByText("This folder's sync records are damaged")).toBeVisible();

    const { dialog } = await openStopSyncing();

    expect(dialog.textContent).toContain('To sync it again, choose a new, empty folder.');
    expect(dialog.textContent).not.toContain('choose this folder again');
  });
});

test('the folder lookup can be retried and keeps the picker available after a rejected read, and a picked folder that could not be read says its own reason until the picker is cancelled', async () => {
  const nothingFound = "Couldn't find a folder. Try again or choose another folder.";
  const lookup = Promise.withResolvers<CloudFolderSuggestion>();
  const suggestFolder = vi
    .fn(() => lookup.promise)
    .mockResolvedValueOnce({ ok: false, reason: 'lookup' });
  const bridge = mount(
    null,
    (bridge) =>
      bridge.bindFolder.mockResolvedValueOnce(UNREADABLE).mockResolvedValueOnce(CANCELLED),
    { suggestFolder },
  );
  const dialog = await setup();
  expect(await dialog.findByRole('alert')).toHaveTextContent(nothingFound);
  expect(dialog.getByRole('button', { name: 'Choose another folder' })).toBeEnabled();
  await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
  expect(await dialog.findByRole('status')).toHaveTextContent('Finding a folder');
  expect(dialog.getByRole('button', { name: 'Use this folder' })).toBeDisabled();
  await act(async () => lookup.reject(new Error('unavailable')));
  expect(await dialog.findByRole('alert')).toHaveTextContent(nothingFound);

  await userEvent.click(dialog.getByRole('button', { name: 'Choose another folder' }));
  await vi.waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(CANNOT_READ));
  expect(dialog.getByText(LOCKED_FOLDER)).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
  await vi.waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(nothingFound));
  expect(dialog.queryByText(LOCKED_FOLDER)).toBeNull();
  expect(bridge.bindFolder.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL }],
    [{ projectUrl: BRAIN_URL }],
  ]);
  expect(suggestFolder).toHaveBeenCalledTimes(2);
});

function safety(kinds: readonly string[] = []): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 4,
    phase: kinds.length ? 'paused' : 'ready',
    holds: kinds.map((kind) => ({ kind, since: 1, detail: {} })),
    rescanRequired: false,
  };
}

function missing(kinds: readonly string[] = ['root-missing']): CloudFolderState {
  return folderState({ phase: 'paused', safety: safety(kinds) });
}

const ELSEWHERE = '/Users/ada/Elsewhere';

test('a linked folder in sync shows its path and what can be done with it, with no status line, alert or Git branches', async () => {
  const folderGitCoverage = vi.fn<FolderBridge['folderGitCoverage']>(async () => ({
    ok: true,
    status: safety(),
    coverage: { ...GIT, policyState: 'none', repositories: [] },
  }));
  mount(folderState({ safety: safety() }), undefined, { folderGitCoverage });
  await expect.poll(() => folderGitCoverage.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(shownPath()).toBe(FOLDER);
  expect(screen.getByTestId('folder-sync-path').textContent).toBe(FOLDER);
  expect(statusLine()).toBeNull();
  expect(shownButtons()).toEqual([
    'Open folder',
    'Change folder',
    'Stop syncing',
    'Remove from this device',
  ]);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('Git branches')).toBeNull();
});

test('routine work leaves the row quiet and the layout still, while a wait or hold shows its line, and none raises an alert', async () => {
  const bridge = mount(folderState({ safety: safety() }));
  const label = await screen.findByText('Folder', { exact: true });
  const change = screen.getByRole('button', { name: 'Change folder' });
  const remove = screen.getByRole('button', { name: 'Remove from this device' });
  const place = () => [
    label.getBoundingClientRect().top,
    change.getBoundingClientRect().top,
    remove.getBoundingClientRect().top,
  ];
  const settled = place();
  expect(shownPath()).toBe(FOLDER);
  expect(statusLine()).toBeNull();
  const steps: readonly [CloudFolderState, string | null][] = [
    [
      folderState({
        phase: 'syncing',
        pending: 2,
        safety: {
          ...safety(),
          phase: 'settling',
          settling: {
            phase: 'settling',
            generation: 2,
            outboundOpen: false,
            waitingSinceMs: 1,
            activePath: 'notes/busy.md',
            pendingRelevance: 1,
            rescanRequired: false,
            hintCount: 1,
          },
        },
      }),
      'Waiting for changes to finish · Still changing: notes/busy.md',
    ],
    [folderState({ safety: { ...safety(), phase: 'checking' } }), null],
    [
      folderState({
        phase: 'paused',
        safety: {
          ...safety(),
          phase: 'paused',
          holds: [
            { kind: 'access-unavailable', since: 1, detail: { cause: 'folder-sync-unregistered' } },
          ],
        },
      }),
      'Connecting',
    ],
    [folderState({ safety: safety() }), null],
  ];
  for (const [state, line] of steps) {
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state }));
    if (line === null) {
      await expect.poll(statusLine).toBeNull();
      expect(place()).toEqual(settled);
    } else expect(await screen.findByText(line)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  }
  expect(screen.queryByText(/Waiting for local changes|All uploads for this folder/)).toBeNull();
});

test('a refused Change folder says why under the control, keeps the folder, and goes away once the folder turns out to be missing', async () => {
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockResolvedValue({
      ok: false,
      reason: 'unsafe-location',
      unsafeLocation: 'home-directory',
      message: RAW_FOLDER_ERROR,
    }),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Change folder' }));
  const refusal = "That's your home folder. Choose a folder inside it instead.";
  expect(await screen.findByRole('alert')).toHaveTextContent(refusal);
  expect(screen.queryByText(RAW_FOLDER_ERROR)).toBeNull();
  expect(shownPath()).toBe(FOLDER);
  expect(bridge.changeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);

  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: missing() }));
  expect(await screen.findByText('Folder not found')).toBeVisible();
  expect(screen.queryByText(refusal)).toBeNull();
});

test('Stop syncing confirms first, names the folder and the brain, and Escape returns focus to Stop syncing', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  const bridge = mount(folderState({ safety: safety() }), undefined, { removeFolder });
  const { opener, dialog } = await openStopSyncing();
  expect(dialog.textContent).toContain(
    `${FOLDER} stops syncing and keeps its files. Field notes stays in the cloud, and you can choose this folder again later.`,
  );
  expect(dialog.textContent).not.toMatch(/haven't synced/);
  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(opener).toHaveFocus();
  expect(bridge.unbindFolder).not.toHaveBeenCalled();
  expect(removeFolder).not.toHaveBeenCalled();
});

test('a confirmed Stop syncing sends one call, even offline, keeps the folder, names it once, and leaves only Choose folder', async () => {
  const online = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(online));
  const unlinked = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    unlinked.mockRestore();
    toast.clearAll();
  });
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  const bridge = mount(
    folderState(),
    (bridge) =>
      bridge.unbindFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: null });
        return { ok: true };
      }),
    { removeFolder },
  );
  onlineManager.setOnline(false);
  const { dialog, confirm } = await openStopSyncing();
  expect(dialog.textContent).toContain(
    "Changes that haven't synced yet stay in the folder and sync when you choose it again.",
  );
  await userEvent.dblClick(confirm);
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(screen.getByText(NOT_LINKED)).toBeVisible();
  expect(screen.queryByText(/Last linked/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Link again' })).toBeNull();
  expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(removeFolder).not.toHaveBeenCalled();
  expect(
    unlinked.mock.calls.map(([notice]) => ({
      ...notice,
      title: renderedMessageText(notice.title),
    })),
  ).toEqual([{ title: `Stopped syncing ⁦${FOLDER}⁩`, tone: 'success' }]);
});

test('each refused Stop syncing keeps the dialog open and says why, and the next time it opens it says nothing', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const refusals = [
    [
      'stop-refused',
      "Couldn't stop syncing this folder because OpenKnowledge can't save some edits yet. Keep OpenKnowledge open and try again.",
    ],
    ['signed-out', 'Sign in to this brain to stop syncing its folder.'],
    ['error', "Couldn't stop syncing this folder. Try again."],
  ] as const;
  const bridge = mount(folderState());
  const { opener, confirm, dialog } = await openStopSyncing();
  for (const [reason, message] of refusals) {
    const answer = Promise.withResolvers<CloudFolderUnbindResult>();
    bridge.unbindFolder.mockReturnValueOnce(answer.promise);
    await userEvent.click(confirm);
    await expect
      .element(await within(dialog).findByRole('button', { name: 'Stopping' }))
      .toHaveAttribute('aria-busy', 'true');
    await act(async () =>
      answer.resolve({ ok: false, reason, message: 'internal recovery failure' }),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    expect(dialog.textContent).not.toContain('internal recovery failure');
  }
  expect(shownPath()).toBe(FOLDER);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await expect.element(opener).toHaveFocus();
  const again = await openStopSyncing();
  expect(within(again.dialog).queryByRole('alert')).toBeNull();
});

test('a missing folder keeps its path, says what was last known and what to do, and can still be restarted, or stopped without removing anything', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  const bridge = mount(
    { ...missing(), restartable: true },
    (bridge) =>
      bridge.unbindFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: null });
        return { ok: true };
      }),
    {
      removeFolder,
      folderGitCoverage: async () => ({ ok: true, status: safety(), coverage: GIT }),
    },
  );
  const notice = within(await screen.findByRole('group', { name: 'Folder not found' }));
  expect(notice.getByRole('alert')).toHaveTextContent(
    "Folder not foundWhen OpenKnowledge last looked, this brain's folder wasn't at this location. It may have been moved, renamed or deleted, its drive may not be connected, or a different folder may be there now. Nothing syncs, and nothing is deleted in the cloud.",
  );
  expect(
    notice.getByText(
      "Check again looks now: if the folder is back, syncing resumes, and if a different folder is there you're asked before it's used. If the folder moved on the same drive, choose Locate folder and pick it, or pick an empty folder to download this brain into.",
    ),
  ).toBeVisible();
  expect(shownButtons()).toEqual([
    'Check again',
    'Locate folder',
    'Restart folder sync',
    'Stop syncing',
  ]);
  expect(shownPath()).toBe(FOLDER);
  expect(screen.queryByText('Git branches')).toBeNull();

  const { confirm } = await openStopSyncing();
  await userEvent.click(confirm);
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(removeFolder).not.toHaveBeenCalled();
});

test('Locate folder changes nothing when the picked folder is refused, and links the folder where it is now once it is found', async () => {
  const moved = '/Volumes/Work SSD/Field notes';
  const bridge = mount(missing(), (bridge) =>
    bridge.changeFolder.mockResolvedValueOnce(REFUSED).mockImplementationOnce(async () => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ folder: moved, safety: safety() }),
      });
      return { ok: true, folder: moved };
    }),
  );
  const locate = await screen.findByRole('button', { name: 'Locate folder' });
  await userEvent.click(locate);
  expect(await screen.findByText(NOT_THIS_BRAINS)).toBeVisible();
  expect(screen.getByText('Folder not found')).toBeVisible();
  expect(shownPath()).toBe(FOLDER);

  await userEvent.click(locate);
  await expect.poll(shownPath).toBe(moved);
  expect(screen.queryByText('Folder not found')).toBeNull();
  await expect.element(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus();
  expect(bridge.changeFolder.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL }],
    [{ projectUrl: BRAIN_URL }],
  ]);
});

test('Check again says when the folder is still missing or changed since it was shown, and reconnects it once it is back', async () => {
  const refusal = { ok: false, message: 'host text' } as const;
  const reconnectFolder = vi
    .fn<FolderBridge['reconnectFolder']>()
    .mockResolvedValueOnce({
      ...refusal,
      reason: 'root-missing',
      status: safety(['root-missing']),
    })
    .mockResolvedValueOnce({ ...refusal, reason: 'stale', status: null });
  const folderSafetyStatus = vi.fn<FolderBridge['folderSafetyStatus']>(async () => ({
    ok: true,
    status: { ...safety(['root-missing']), generation: 5 },
  }));
  const bridge = mount(missing(), undefined, { reconnectFolder, folderSafetyStatus });
  const check = await screen.findByRole('button', { name: 'Check again' });
  await userEvent.click(check);
  expect(
    await screen.findByText(
      "The folder still isn't at this location. Choose Locate folder to pick it where it is now.",
    ),
  ).toBeVisible();
  expect(folderSafetyStatus).not.toHaveBeenCalled();

  await userEvent.click(check);
  expect(await screen.findByText(/Folder sync changed since this was shown/)).toBeVisible();
  expect(folderSafetyStatus.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);

  reconnectFolder.mockImplementationOnce(async () => {
    bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) });
    return { ok: true, status: safety() };
  });
  await userEvent.click(check);
  await expect.element(await screen.findByRole('button', { name: 'Change folder' })).toHaveFocus();
  expect(statusLine()).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(reconnectFolder.mock.calls).toEqual(
    [4, 4, 5].map((generation) => [{ projectUrl: BRAIN_URL, bindingId: 'binding-1', generation }]),
  );
});

test('Check again that finds a different folder leads to Use this folder, and Cancel returns to Check again', async () => {
  const reconnectFolder = vi.fn<FolderBridge['reconnectFolder']>(async () => ({
    ok: false,
    reason: 'identity-changed',
    message: 'the folder at this path is a different folder',
    status: safety(['root-missing']),
  }));
  const confirmFolderReplacement = vi.fn<FolderBridge['confirmFolderReplacement']>();
  mount(missing(), undefined, { reconnectFolder, confirmFolderReplacement });
  const check = await screen.findByRole('button', { name: 'Check again' });
  await userEvent.click(check);
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Use this folder instead?' }),
  );
  expect(dialog.getByText(/isn't the one this brain was linked to/)).toBeVisible();
  expect(dialog.getByText(/doesn't approve deleting anything in the cloud/)).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(check).toHaveFocus();
  expect(confirmFolderReplacement).not.toHaveBeenCalled();
});

test('a replaced folder offers Use this folder, which replaces it with the shown binding', async () => {
  const confirmFolderReplacement = vi.fn<FolderBridge['confirmFolderReplacement']>();
  const bridge = mount(missing(['root-replaced']), undefined, { confirmFolderReplacement });
  confirmFolderReplacement.mockImplementation(async () => {
    bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) });
    return { ok: true, status: safety() };
  });
  const notice = within(await screen.findByRole('group', { name: 'Folder was replaced' }));
  expect(notice.getByRole('alert')).toHaveTextContent(
    'Folder was replacedWhen OpenKnowledge last looked, a different folder was at this location. Nothing syncs, and nothing is deleted in the cloud, until you choose what to do.',
  );
  expect(
    notice.getByText(
      "To keep the original folder, choose Locate folder and pick it, or pick an empty folder to download this brain into. To sync the folder that's there now instead, choose Use this folder; you confirm before anything changes.",
    ),
  ).toBeVisible();
  expect(notice.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Use this folder',
    'Locate folder',
  ]);
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
  const use = notice.getByRole('button', { name: 'Use this folder' });
  await userEvent.click(use);
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Use this folder instead?' }),
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(use).toHaveFocus();
  await userEvent.click(use);
  await userEvent.click(
    within(await screen.findByRole('alertdialog', { name: 'Use this folder instead?' })).getByRole(
      'button',
      { name: 'Use this folder' },
    ),
  );
  expect(await screen.findByRole('button', { name: 'Change folder' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
  expect(statusLine()).toBeNull();
  expect(confirmFolderReplacement.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL, bindingId: 'binding-1', generation: 4 }],
  ]);
});

test('another reason sync is paused shows above the row with its own action, beside the missing folder', async () => {
  mount(missing(['root-missing', 'branch-mismatch']));
  await screen.findByText('Folder not found');
  const alerts = screen.getAllByRole('alert');
  expect(alerts).toHaveLength(2);
  expect(within(alerts[0]).getByText(/Sync is paused because 1 repository/)).toBeVisible();
  expect(within(alerts[0]).queryByText('Folder not found')).toBeNull();
  expect(
    within(alerts[0]).getByRole('button', { name: 'Sync from the checked-out branches' }),
  ).toBeVisible();
  expect(screen.getAllByText('Folder not found')).toHaveLength(1);
});

async function findSyncedBranch(branch: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Git repositories in this folder' });
  const row = within(list).getByTestId('settings-cloud-folder-branch-repository');
  await expect
    .poll(() => within(row).getByTestId('settings-cloud-folder-branch-name').textContent)
    .toBe(branch);
  expect(row).toBeVisible();
  expect(within(row).getByText('This folder')).toBeVisible();
  expect(within(row).getByTestId('settings-cloud-folder-branch-path').textContent).toBe(FOLDER);
  return row;
}

const GIT: CloudFolderGitCoverage = {
  coverageRevision: 'rev-1',
  policyRevision: 2,
  policyState: 'confirmed',
  confirmable: true,
  eligibility: 'eligible',
  associations: [],
  blockers: [],
  repositories: [
    {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: FOLDER,
      head: { kind: 'branch', ref: 'refs/heads/docs', resolved: true },
      suggestedRef: 'refs/heads/docs',
      chosenRef: 'refs/heads/docs',
      selectableRefs: ['refs/heads/docs'],
      omittedRefs: 0,
    },
  ],
};

test('opening Folder sync first shows branch coverage after main accepts the brain', async () => {
  const brain = showCloudBrain();
  mount(
    folderState(),
    (bridge) => {
      noteAppliedReport({ kind: 'home', place: { host: 'device' } });
      bridge.getFolderState.mockImplementation(async () => {
        if (appliedWindowView() !== brain) {
          throw new Error("Folder sync actions can only access this window's brain.");
        }
        return folderState();
      });
    },
    {
      folderGitCoverage: async () => {
        if (appliedWindowView() !== brain) {
          throw new Error("Folder sync actions can only access this window's brain.");
        }
        return { ok: true, status: safety(), coverage: GIT };
      },
    },
  );
  expect(await screen.findByText('Loading')).toBeVisible();
  act(() => noteAppliedReport(brain));
  await findSyncedBranch('docs');
  expect(screen.queryByRole('button', { name: /instead/ })).toBeNull();
});

test('a folder linked while its sync is still starting shows the Git branches row once sync is ready', async () => {
  let answers = false;
  const folderGitCoverage = vi.fn<FolderBridge['folderGitCoverage']>(async () =>
    answers
      ? { ok: true, status: safety(), coverage: GIT }
      : { ok: false, reason: 'busy', message: 'not-ready', status: null },
  );
  const bridge = mount(
    folderState({ phase: 'starting', safety: { ...safety(), phase: 'settling' } }),
    undefined,
    { folderGitCoverage },
  );
  await expect.poll(() => folderGitCoverage.mock.calls.length).toBe(1);
  await act(async () => {});
  expect(screen.queryByText('Git branches')).toBeNull();
  answers = true;
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) }));
  await findSyncedBranch('docs');
});

test('a read of the Git branches that the next sync phase overtakes fills the empty row until the later one answers', async () => {
  const reads: ReturnType<
    typeof Promise.withResolvers<Awaited<ReturnType<FolderBridge['folderGitCoverage']>>>
  >[] = [];
  const settling: CloudFolderSafety = { ...safety(), phase: 'settling' };
  const answer = (branch: string) => ({
    ok: true as const,
    status: settling,
    coverage: {
      ...GIT,
      repositories: GIT.repositories.map((repository) => ({
        ...repository,
        chosenRef: `refs/heads/${branch}`,
      })),
    },
  });
  const bridge = mount(folderState({ safety: safety() }), undefined, {
    folderGitCoverage: () => {
      const read = Promise.withResolvers<Awaited<ReturnType<FolderBridge['folderGitCoverage']>>>();
      reads.push(read);
      return read.promise;
    },
  });
  await expect.poll(() => reads.length).toBe(1);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: settling }) }));
  await expect.poll(() => reads.length).toBe(2);

  await act(async () => reads[0]?.resolve(answer('docs')));
  await findSyncedBranch('docs');
  await act(async () => reads[1]?.resolve(answer('main')));
  await findSyncedBranch('main');
});

test('a coverage re-read that fails after the branch holds change keeps the Git branches row', async () => {
  let rereadFails = false;
  const folderGitCoverage = vi.fn<FolderBridge['folderGitCoverage']>(async () => {
    if (rereadFails) throw new Error('background process busy');
    return { ok: true, status: safety(['access-unavailable']), coverage: GIT };
  });
  const paused = (kinds: readonly string[]) =>
    folderState({ phase: 'paused', safety: safety(kinds) });
  const bridge = mount(paused(['access-unavailable']), undefined, { folderGitCoverage });
  await findSyncedBranch('docs');
  rereadFails = true;
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: paused(['access-unavailable', 'branch-mismatch']),
    }),
  );
  await expect.poll(() => folderGitCoverage.mock.calls.length).toBe(2);
  await act(async () => {});
  await findSyncedBranch('docs');
  expect(
    screen.getAllByRole('button', { name: /branch|instead/ }).map((b) => b.textContent),
  ).toEqual(['Sync from the checked-out branches']);
});

test('a folder paused by its Git branch offers the branch action once, and the row offers it again after', async () => {
  let status = safety(['branch-mismatch']);
  const bridge = mount(folderState({ phase: 'paused', safety: status }), undefined, {
    folderGitCoverage: async () => ({
      ok: true,
      status,
      coverage: { ...GIT, eligibility: 'held' },
    }),
  });
  await findSyncedBranch('docs');
  const notice = within(screen.getByRole('alert'));
  expect(notice.getByRole('button', { name: 'Sync from the checked-out branches' })).toBeVisible();
  expect(screen.getAllByRole('button', { name: /branch|instead/ })).toHaveLength(1);
  status = { ...safety(), generation: 5 };
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: status }) }));
  expect(await screen.findByRole('button', { name: 'Sync docs instead' })).toBeVisible();
  expect(screen.getAllByRole('button', { name: /branch|instead/ })).toHaveLength(1);
});

test('the Git branches row updates after switching to the checked-out branch from the safety notice', async () => {
  const initialSafety = safety(['branch-selection-required']);
  let status = initialSafety;
  let coverage: CloudFolderGitCoverage = {
    ...GIT,
    policyState: 'none',
    repositories: GIT.repositories.map((repository) => ({ ...repository, chosenRef: null })),
  };
  mount(folderState({ phase: 'paused', safety: initialSafety }), undefined, {
    folderGitCoverage: async () => ({ ok: true, status, coverage }),
    confirmFolderBranches: async () => {
      status = { ...safety(), generation: initialSafety.generation + 1 };
      coverage = GIT;
      return { ok: true, status, policyRevision: GIT.policyRevision };
    },
  });
  expect(await screen.findByText("Doesn't sync from a branch yet")).toBeVisible();
  const notice = within(screen.getByRole('alert'));
  await userEvent.click(notice.getByRole('button', { name: 'Sync from the checked-out branches' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Sync docs instead?' }));
  await userEvent.click(await dialog.findByRole('button', { name: 'Sync docs instead' }));
  await findSyncedBranch('docs');
});

test('switching to the checked-out branch from the row shows the newly locked branch', async () => {
  let coverage: CloudFolderGitCoverage = {
    ...GIT,
    eligibility: 'held',
    repositories: GIT.repositories.map((repository) => ({
      ...repository,
      head: { kind: 'branch', ref: 'refs/heads/main', resolved: true },
      suggestedRef: 'refs/heads/main',
      selectableRefs: ['refs/heads/main'],
    })),
  };
  const confirmFolderBranches = vi.fn<FolderBridge['confirmFolderBranches']>(
    async ({ selections }) => {
      coverage = {
        ...coverage,
        eligibility: 'eligible',
        repositories: coverage.repositories.map((repository) => ({
          ...repository,
          chosenRef:
            selections.find(({ coverageRoot }) => coverageRoot === repository.coverageRoot)
              ?.branchRef ?? repository.chosenRef,
        })),
      };
      return { ok: true, status: safety(), policyRevision: GIT.policyRevision + 1 };
    },
  );
  mount(folderState({ safety: safety() }), undefined, {
    folderGitCoverage: async () => ({ ok: true, status: safety(), coverage }),
    confirmFolderBranches,
  });
  await findSyncedBranch('docs');
  await userEvent.click(screen.getByRole('button', { name: 'Sync main instead' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Sync main instead?' }));
  expect(dialog.getByText('Syncs from', { exact: false })).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Sync main instead' }));
  await findSyncedBranch('main');
  expect(confirmFolderBranches.mock.calls[0]?.[0].selections).toEqual([
    { coverageRoot: '', branchRef: 'refs/heads/main' },
  ]);
});

test('setup can answer the Git branch question while the folder operation is pending', async () => {
  const listeners = new Set<(request: CloudFolderBranchRequest) => void>();
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const answerFolderBranchRequest = vi.fn<FolderBridge['answerFolderBranchRequest']>(async () => {
    answer.resolve({ ok: true, folder: FOLDER });
  });
  mount(
    null,
    (bridge) => {
      bridge.bindFolder.mockImplementation(() => {
        for (const handler of listeners)
          handler({
            projectUrl: BRAIN_URL,
            projectName: 'Field notes',
            requestId: 'branches',
            folder: FOLDER,
            proposal: GIT,
          });
        return answer.promise;
      });
    },
    {
      onFolderBranchRequest: (handler) => {
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
      answerFolderBranchRequest,
    },
  );
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  const branches = within(await screen.findByRole('dialog', { name: 'Sync these branches' }));
  await userEvent.click(branches.getByRole('button', { name: 'Sync these branches' }));
  await expect
    .poll(() => answerFolderBranchRequest.mock.calls)
    .toEqual([
      [{ requestId: 'branches', selections: [{ coverageRoot: '', branchRef: 'refs/heads/docs' }] }],
    ]);
});

test('cancelling removal of the named folder returns focus without removing it', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  mount(folderState({ safety: safety() }), undefined, { removeFolder });
  const opener = await screen.findByRole('button', { name: 'Remove from this device' });
  await userEvent.click(opener);
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Remove Field notes from this device?' }),
  );
  expect(dialog.getByText(FOLDER)).toBeVisible();
  expect(dialog.queryByText(/changes that have not synced/)).toBeNull();
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(opener).toHaveFocus();
  expect(removeFolder).not.toHaveBeenCalled();
});

test('a confirmed offline removal stays pending through stopping and announces the move once', async () => {
  const answer = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
  const removeFolder = vi.fn<FolderBridge['removeFolder']>(() => answer.promise);
  const notice = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    notice.mockRestore();
    toast.clearAll();
  });
  const bridge = mount(folderState(), undefined, { removeFolder });
  const prior = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(prior));
  onlineManager.setOnline(false);
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  const confirm = dialog.getByRole('button', { name: 'Remove from this device' });
  await userEvent.dblClick(confirm);
  await expect.element(confirm).toHaveAttribute('aria-busy', 'true');
  expect(removeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL, confirmedFolder: FOLDER }]]);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  expect(dialog.getByRole('button', { name: 'Cancel' })).toHaveAttribute('aria-disabled', 'true');
  expect(notice).not.toHaveBeenCalled();
  await act(async () => answer.resolve({ ok: true }));
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(
    notice.mock.calls.map(([shown]) => ({ ...shown, title: renderedMessageText(shown.title) })),
  ).toEqual([
    { title: `\u2066${FOLDER}\u2069 moved to the Trash and stopped syncing.`, tone: 'success' },
  ]);
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
});

test('changes found while the confirmation is open are announced and join its description, and go once sync settles', async () => {
  const bridge = mount(folderState({ safety: safety() }));
  const warning = /This folder may have changes that have not synced/;
  const { popup, dialog } = await openRemoval();
  expect(dialog.queryByText(warning)).toBeNull();
  const liveRegions = dialog.getAllByRole('status');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ phase: 'syncing', pending: 1, safety: safety() }),
    }),
  );
  const shown = await dialog.findByText(warning);
  expect(liveRegions).toContain(shown.closest('[role="status"]'));
  expect(popup).toHaveAccessibleDescription(warning);
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) }));
  await expect.poll(() => dialog.queryByText(warning)).toBeNull();
});

test('an open confirmation holds while the window stops reporting this brain', async () => {
  mount(folderState({ safety: safety() }));
  const brain = appliedWindowView();
  if (brain === null) throw new Error('Missing applied brain report');
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
  act(() => noteAppliedReport({ kind: 'other', place: null }));
  expect(await dialog.findByText('Checking for changes that have not synced')).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeDisabled();
  act(() => noteAppliedReport(brain));
  await expect
    .poll(() => dialog.queryByText('Checking for changes that have not synced'))
    .toBeNull();
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
});

async function openRemoval() {
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const popup = await screen.findByRole('alertdialog', {
    name: 'Remove Field notes from this device?',
  });
  return { popup, dialog: within(popup) };
}

test('each refused removal that changed nothing says why in the same confirmation, which can be tried again', async () => {
  const refusals = [
    ['signed-out', 'Sign in to this brain to remove its folder from this device.'],
    ['folder-changed', 'This brain is now linked to a different folder. Nothing was removed.'],
    [
      'stop-refused',
      'The folder is still linked because OpenKnowledge can’t save some edits. Keep OpenKnowledge open and try again when it can save files on this device.',
    ],
    [
      'error',
      'OpenKnowledge couldn’t confirm whether the folder was removed. Check its location and the Trash before trying again.',
    ],
  ] as const;
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  mount(folderState({ safety: safety() }), undefined, { removeFolder });
  const { popup, dialog } = await openRemoval();
  for (const [reason, message] of refusals) {
    removeFolder.mockResolvedValueOnce({ ok: false, reason, message: RAW_FOLDER_ERROR });
    await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
    await expectDialogSays(popup, message, reason);
    expect.soft(dialog.queryByText(RAW_FOLDER_ERROR), reason).toBeNull();
    expect.soft(dialog.getByRole('button', { name: 'Cancel' }), reason).toBeEnabled();
  }
});

test('a changed synced path needs fresh consent before a removal can be sent, and a folder stopped in another window ends the question', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>(async () => ({ ok: true }));
  const bridge = mount(folderState(), undefined, { removeFolder });
  await openRemoval();
  const nextFolder = '/Volumes/Fieldwork/Observations';
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ folder: nextFolder }) }));
  await expect.poll(shownPath).toBe(nextFolder);
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  expect(removeFolder).not.toHaveBeenCalled();
  const { dialog: fresh } = await openRemoval();
  expect(fresh.getByText(nextFolder)).toBeVisible();
  expect(fresh.queryByText(FOLDER)).toBeNull();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
});

test('a missing folder refusal offers Stop syncing without asking again', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
  const removeFolder = vi.fn<FolderBridge['removeFolder']>(() => pending.promise);
  const turnedOff = Promise.withResolvers<void>();
  const bridge = mount(
    folderState({ safety: safety() }),
    (b) =>
      b.unbindFolder.mockImplementation(async () => {
        await turnedOff.promise;
        b.emit({ projectUrl: BRAIN_URL, state: null });
        return { ok: true };
      }),
    { removeFolder },
  );
  const { dialog } = await openRemoval();
  await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
  await expect
    .element(await dialog.findByRole('button', { name: 'Removing' }))
    .toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        phase: 'paused',
        pauseReason: 'folder-missing',
        safety: {
          ...safety(),
          phase: 'paused',
          holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
        },
      }),
    }),
  );
  await act(async () =>
    pending.resolve({ ok: false, reason: 'folder-missing', message: RAW_FOLDER_ERROR }),
  );
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    'OpenKnowledge couldn’t find the folder at this location, so nothing was moved to the Trash. The folder is still linked.',
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Stop syncing' }));
  await expect
    .element(await dialog.findByRole('button', { name: 'Stopping' }))
    .toHaveAttribute('aria-busy', 'true');
  await act(async () => turnedOff.resolve());
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(removeFolder).toHaveBeenCalledTimes(1);
});

test('a folder that goes missing before removal is confirmed closes the confirmation', async () => {
  const bridge = mount(folderState({ safety: safety() }));
  await openRemoval();
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        phase: 'paused',
        pauseReason: 'folder-missing',
        safety: safety(['root-missing']),
      }),
    }),
  );
  await screen.findByText('Folder not found');
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
});

test.each(['busy', 'error'] as const)(
  'a %s removal answer follows the other window',
  async (reason) => {
    const pending = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
    const shown = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      shown.mockRestore();
      toast.clearAll();
    });
    const bridge = mount(folderState({ safety: safety() }), undefined, {
      removeFolder: () => pending.promise,
    });
    const { dialog } = await openRemoval();
    await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
    await expect
      .element(await dialog.findByRole('button', { name: 'Removing' }))
      .toHaveAttribute('aria-busy', 'true');
    if (reason !== 'busy') act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
    await act(async () => pending.resolve({ ok: false, reason, message: RAW_FOLDER_ERROR }));
    const surviving = await screen.findByRole('button', {
      name: reason === 'busy' ? 'Remove from this device' : 'Choose folder',
    });
    await expect.element(surviving).toHaveFocus();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    if (reason !== 'busy') {
      expect(screen.queryByRole('button', { name: 'Remove from this device' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Stop syncing' })).toBeNull();
    }
    const tones = shown.mock.calls.map(([notice]) => notice.tone);
    expect(tones).not.toContain('success');
    if (reason !== 'error') expect(tones).not.toContain('error');
  },
);

test.each([
  [
    'trash-refused',
    'OpenKnowledge didn’t move the folder to the Trash, so nothing was removed. The folder is still linked. Choose Stop syncing to keep its files where they are.',
  ],
  [
    'moved-not-turned-off',
    'Your folder moved to the Trash, but it’s still linked. Choose Stop syncing to finish.',
  ],
] as const)(
  'a %s removal says so and offers Stop syncing, until another window stops it',
  async (reason, message) => {
    const bridge = mount(folderState({ safety: safety() }), undefined, {
      removeFolder: async () => ({ ok: false, reason, message: RAW_FOLDER_ERROR }),
    });
    const { dialog } = await openRemoval();
    await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
    await vi.waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(message));
    expect(dialog.getByRole('button', { name: 'Stop syncing' })).toBeEnabled();
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
    await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
    await expect
      .element(await screen.findByRole('button', { name: 'Choose folder' }))
      .toHaveFocus();
  },
);

function stoppingFrom(folder: string): CloudFolderState {
  const since = Date.now();
  return folderState({
    folder,
    phase: 'paused',
    safety: {
      ...safety(),
      phase: 'paused',
      holds: [
        {
          kind: 'binding-disabled',
          since,
          detail: { cause: 'turned-off' },
          causes: [{ since, detail: { cause: 'turned-off' } }],
        },
      ],
    },
  });
}

function watchText(isInBetween: (text: string) => boolean) {
  const seen: string[] = [];
  const check = (text: string | null) => {
    if (text !== null && isInBetween(text)) seen.push(text);
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) check(node.textContent);
      if (record.type === 'characterData') check(record.target.textContent);
    }
    check(document.body.textContent);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    observer.takeRecords();
    check(document.body.textContent);
    return seen;
  };
}

const STOPPED_NOTICE = /Syncing was stopped for this folder|Paused since/;

test('Stop syncing shows nothing in between: the rows and the words of the dialog stay as they were, then the unlinked row appears once', async () => {
  const answer = Promise.withResolvers<CloudFolderUnbindResult>();
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.unbindFolder.mockReturnValue(answer.promise),
  );
  const { dialog, confirm } = await openStopSyncing();
  const words = `${FOLDER} stops syncing and keeps its files.`;
  expect(dialog.textContent).toContain(words);
  const blanked = watchText(() => dialog.isConnected && !dialog.textContent.includes(words));
  let answered = false;
  const inBetween = watchText(
    (text) =>
      STOPPED_NOTICE.test(text) ||
      /\bPaused\b/.test(text) ||
      (/No folder linked/.test(text) && !answered),
  );
  await userEvent.click(confirm);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  expect(shownPath()).toBe(FOLDER);
  expect(statusLine()).toBeNull();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  await act(async () => {});
  expect(shownPath()).toBe(FOLDER);
  expect(statusLine()).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Stopping' })).toHaveAttribute(
    'aria-busy',
    'true',
  );
  answered = true;
  await act(async () => answer.resolve({ ok: true }));
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  await expect.poll(() => dialog.isConnected).toBe(false);
  expect(inBetween()).toEqual([]);
  expect(blanked()).toEqual([]);
});

test('Open folder asks the host for it, and its error clears once the folder is found again', async () => {
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.openFolder.mockResolvedValue({ ok: false, reason: 'folder-missing' }),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Open folder' }));
  expect(await screen.findByTestId('folder-sync-open-error')).toHaveTextContent('Folder not found');
  expect(bridge.openFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);

  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: missing() }));
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) }));

  expect(await screen.findByRole('button', { name: 'Change folder' })).toBeVisible();
  expect(statusLine()).toBeNull();
  expect(screen.queryByTestId('folder-sync-open-error')).toBeNull();
});

function headerBadge(): HTMLElement | null {
  return screen.queryByTestId('cloud-folder-badge');
}

test('a Stop syncing the background host is slow to finish raises nothing in the header', async () => {
  const answer = Promise.withResolvers<CloudFolderUnbindResult>();
  const bridge = installDesktop(folderState({ safety: safety() }));
  bridge.unbindFolder.mockReturnValue(answer.promise);
  renderFolderSync();
  const { confirm } = await openStopSyncing();
  await userEvent.click(confirm);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
  expect(headerBadge()).toBeNull();

  await act(async () => answer.resolve({ ok: true }));
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
  expect(headerBadge()).toBeNull();
});

test('a Stop syncing whose new state never arrives stops waiting, so the dialog is not left busy', async () => {
  const answer = Promise.withResolvers<CloudFolderUnbindResult>();
  mount(folderState({ safety: safety() }), (bridge) =>
    bridge.unbindFolder.mockReturnValue(answer.promise),
  );
  const { dialog, confirm } = await openStopSyncing();
  await userEvent.click(confirm);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => answer.resolve({ ok: true }));
  expect(within(dialog).getByRole('button', { name: 'Stopping' })).toHaveAttribute(
    'aria-busy',
    'true',
  );
  act(() => {
    vi.advanceTimersByTime(FOLDER_LINK_CATCH_UP_MS);
  });
  vi.useRealTimers();
  await expect.poll(() => screen.queryByRole('button', { name: 'Stopping' })).toBeNull();
  expect(shownPath()).toBe(FOLDER);
  expect(statusLine()).toBeNull();
});

test('Change folder shows nothing in between, and waits for the new folder even when the answer comes first', async () => {
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockReturnValue(answer.promise),
  );
  const change = await screen.findByRole('button', { name: 'Change folder' });
  const inBetween = watchText(
    (text) =>
      STOPPED_NOTICE.test(text) ||
      /\bPaused\b/.test(text) ||
      /No folder linked|Choose folder/.test(text),
  );
  await userEvent.click(change);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  await act(async () => answer.resolve({ ok: true, folder: ELSEWHERE }));
  expect(shownPath()).toBe(FOLDER);
  expect(statusLine()).toBeNull();
  expect(change).toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ folder: ELSEWHERE, phase: 'starting', safety: safety() }),
    }),
  );
  await expect.poll(shownPath).toBe(ELSEWHERE);
  expect(statusLine()).toBeNull();
  expect(screen.getByRole('button', { name: 'Change folder' })).toHaveAttribute(
    'aria-busy',
    'false',
  );
  expect(inBetween()).toEqual([]);
});

test('Change folder to a folder whose sync could not start waits for the new folder, then shows its error and retry', async () => {
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockReturnValue(answer.promise),
  );
  const change = await screen.findByRole('button', { name: 'Change folder' });
  await userEvent.click(change);
  await act(async () =>
    answer.resolve({
      ok: false,
      reason: 'not-started',
      folder: ELSEWHERE,
      message: RAW_FOLDER_ERROR,
    }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "This folder is linked, but folder sync couldn't start.",
  );
  expect(screen.queryByText(RAW_FOLDER_ERROR)).toBeNull();
  expect(shownPath()).toBe(FOLDER);
  expect(change).toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        folder: ELSEWHERE,
        phase: 'error',
        lastError: 'This computer could not start a process for folder sync.',
        startRetry: 'waiting',
      }),
    }),
  );
  await expect.poll(shownPath).toBe(ELSEWHERE);
  expect(statusLine()).toBe('Folder sync stopped');
  expect(
    screen.getByText('This computer could not start a process for folder sync.'),
  ).toBeVisible();
  expect(screen.getByTestId('cloud-folder-retrying-hint')).toHaveTextContent(
    'OpenKnowledge keeps trying on its own',
  );
  expect(screen.getByRole('button', { name: 'Retry now' })).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('the Choose folder dialog shows every action inside it', async () => {
  const before = { width: window.innerWidth, height: window.innerHeight };
  onTestFinished(() => page.viewport(before.width, before.height));
  await page.viewport(1000, 800);
  mount(null);
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  const popup = screen.getByRole('dialog', { name: 'Choose folder' }).getBoundingClientRect();
  for (const name of ['Cancel', 'Choose another folder', 'Use this folder']) {
    const button = dialog.getByRole('button', { name }).getBoundingClientRect();
    expect(button.left).toBeGreaterThanOrEqual(popup.left);
    expect(button.right).toBeLessThanOrEqual(popup.right);
    expect(button.bottom).toBeLessThanOrEqual(popup.bottom);
  }
});

test('a folder whose sync stopped unexpectedly says so, restarts once per press, and says when the restart could not reach folder sync', async () => {
  const restarted = Promise.withResolvers<void>();
  const bridge = mount(
    folderState({ phase: 'paused', pauseReason: 'crashed', safety: safety() }),
    (bridge) =>
      bridge.retryFolder
        .mockReturnValueOnce(restarted.promise)
        .mockRejectedValueOnce(new Error('the background process is gone')),
  );
  expect(await screen.findByText('Folder sync stopped unexpectedly')).toBeVisible();
  expect(screen.queryByText('Paused')).toBeNull();
  const restart = screen.getByRole('button', { name: 'Restart folder sync' });
  await userEvent.dblClick(restart);
  await expect.element(restart).toHaveAttribute('aria-busy', 'true');
  expect(bridge.retryFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  await act(async () => restarted.resolve());
  await expect.element(restart).toHaveAttribute('aria-busy', 'false');
  expect(screen.queryByRole('alert')).toBeNull();

  await userEvent.click(restart);
  expect(await screen.findByRole('alert')).toHaveTextContent(TRY_AGAIN);
  await expect.element(restart).toHaveAttribute('aria-busy', 'false');
  expect(restart).toBeEnabled();
});

test('a folder paused because its account signed out says why, with no restart', async () => {
  mount(folderState({ phase: 'paused', pauseReason: 'signed-out', safety: safety() }));
  expect(await screen.findByText('Paused · Sign in to continue')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Restart|Retry/ })).toBeNull();
});

test('a pause the notice above already explains is not explained again in the row', async () => {
  mount(
    folderState({
      phase: 'paused',
      pauseReason: 'signed-out',
      safety: safety(['access-unavailable']),
    }),
  );
  const notice = within(await screen.findByRole('alert'));
  expect(notice.getByText('Access to this brain is unavailable')).toBeVisible();
  expect(screen.getByText('Paused', { exact: true })).toBeVisible();
  expect(screen.queryByText(/Sign in to continue/)).toBeNull();
});

test('Manage background sync opens Startup and background from below the linked folder', async () => {
  installDesktop(folderState(), { iconPlace: 'menu-bar' });
  const device = createDeviceSettingsFixture();
  const { router } = renderFolderSync({ badge: false, device });
  const group = await screen.findByRole('region', { name: 'Background sync' });
  const folder = screen.getByRole('region', { name: 'Folder sync' });
  expect(within(folder).getByRole('button', { name: 'Stop syncing' })).toBeVisible();
  expect(folder.compareDocumentPosition(group)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(within(group).getByText('Enable background sync')).toBeVisible();
  expect(within(group).getByText('This folder syncs only while the app is open')).toBeVisible();
  within(group).getByRole('link', { name: 'Manage' }).focus();
  await userEvent.keyboard('{Enter}');
  expect(
    await screen.findByRole('heading', { name: 'Startup and background', level: 1 }),
  ).toBeVisible();
  expect(router.state.location.pathname).toBe('/~/account/background-process');
});

test('Manage asks about uploads still running in the brain and stays on Folder sync when they are kept', async () => {
  installDesktop(folderState(), { iconPlace: 'menu-bar' });
  initializeBrainScope({ brainPath: '/acme/field-notes' });
  onTestFinished(() => initializeBrainScope({ brainPath: null }));
  onTestFinished(resetBrainSwitchForTests);
  onTestFinished(resetLeaveRequestsForTests);
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => new Promise<Response>(() => {})),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => __resetCloudUploadQueueForTests());
  queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentPath: 'notes.md',
  });
  const device = createDeviceSettingsFixture();
  const { router } = renderFolderSync({ badge: false, device });
  renderWithI18n(<SwitchUploadsPrompt />);
  const group = await screen.findByRole('region', { name: 'Background sync' });
  const folderSync = router.state.location.pathname;
  within(group).getByRole('link', { name: 'Manage' }).focus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => expect(currentLeaveRequests()).toHaveLength(1));
  const [question] = currentLeaveRequests();
  if (question === undefined) throw new Error('Missing uploads question');
  expect(renderedMessageText(question.description)).toBe(
    'Switching to Startup and background stops the uploads still running in this brain.',
  );
  await act(async () => question.stay.run());
  expect(router.state.location.pathname).toBe(folderSync);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('background sync waits for the device read and appears for an off, read-only setting', async () => {
  const place = Promise.withResolvers<BackgroundHostIconPlace | null>();
  installDesktop(folderState({ phase: 'needs-attention' }), { iconPlace: place.promise });
  const device = createDeviceSettingsFixture();
  const held = Promise.withResolvers<Response>();
  device.endpoint.answerLocal('device.settings.get', () => held.promise);
  renderFolderSync({ badge: false, device });
  expect(await screen.findByRole('button', { name: 'Stop syncing' })).toBeVisible();
  await act(async () => {
    place.resolve('menu-bar');
    await place.promise;
  });
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
  await act(async () =>
    held.resolve(
      Response.json({
        settings: {
          'background.showIcon': {
            value: false,
            source: 'unreadable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          },
        },
        unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: 2, column: 3 },
      }),
    ),
  );
  expect(await screen.findByRole('region', { name: 'Background sync' })).toBeVisible();
});

test('background sync goes with the linked folder, comes back with it, and goes once the icon is turned on', async () => {
  const bridge = installDesktop(folderState(), { iconPlace: 'menu-bar' });
  const device = createDeviceSettingsFixture();
  renderFolderSync({ badge: false, device });
  const group = () => screen.queryByRole('region', { name: 'Background sync' });
  await expect.poll(group).toBeVisible();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  expect(await screen.findByRole('button', { name: 'Choose folder' })).toBeVisible();
  expect(group()).toBeNull();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState() }));
  await expect.poll(group).toBeVisible();

  await device.settings.update({ set: { 'background.showIcon': true } });
  await act(() => device.client.invalidateQueries({ queryKey: DEVICE_SETTINGS_KEY }));
  await expect.poll(group).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop syncing' })).toBeVisible();
});

async function openFolderSyncBeforeTheIconAnswer() {
  const answer = Promise.withResolvers<BackgroundHostIconPlace | null>();
  installDesktop(folderState(), { iconPlace: answer.promise });
  const device = createDeviceSettingsFixture();
  const { router } = renderFolderSync({ at: 'editor', badge: false, device });
  await expect.poll(() => device.client.getQueryState(DEVICE_SETTINGS_KEY)?.status).toBe('success');
  await openFolderSyncSettings(router);
  expect(await screen.findByRole('button', { name: 'Stop syncing' })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
  return answer;
}

test('background sync waits for the app to say where its icon goes, then appears', async () => {
  const answer = await openFolderSyncBeforeTheIconAnswer();
  await act(async () => answer.resolve('none'));
  const group = await screen.findByRole('region', { name: 'Background sync' });
  expect(within(group).getByRole('link', { name: 'Manage' })).toBeVisible();
});

test('background sync stays hidden where the app has no place for its icon', async () => {
  const answer = await openFolderSyncBeforeTheIconAnswer();
  await act(async () => {
    answer.resolve(null);
    await answer.promise;
  });
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop syncing' })).toBeVisible();
});
